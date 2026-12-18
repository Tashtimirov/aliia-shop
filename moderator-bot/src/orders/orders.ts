// Заказы через бота: клиент присылает ссылку на товар с любого сайта (Uniqlo, Zara, H&M, Lazada…) или скриншот,
// пишет размер и цвет, бот собирает корзину и отправляет заказ Алие карточкой. Дальше Алия кнопками ведёт
// заказ: сумма → оплата → выкуплено → отправлено с треком, а клиент получает сообщение на каждом шаге.
import { type Bot, type Context, InlineKeyboard } from 'grammy';
import type { GuardStore } from '../store.ts';
import { importOrders, LOGIN_TTL, randomId, type CrmDeps } from './crm.ts';
import { DEFAULT_PRICING, findThb, fmtRub, fmtThb, parseAmount, priceRub, type Pricing } from './pricing.ts';

export interface Item { url?: string; photo?: string; note?: string; thb?: number }
interface Cart { items: Item[]; awaitingNote?: boolean }
export type Status = 'new' | 'priced' | 'paid_claimed' | 'paid' | 'bought' | 'shipped' | 'cancelled';
export interface Order {
  id: number; userId: number; name: string; username?: string; items: Item[]; status: Status;
  thb?: number; rub?: number; track?: string; createdAt: number; cardId?: number; cardChat?: number;
  /** Заметка Алии из CRM, клиент её не видит */
  note?: string;
  /** История статусов для CRM */
  history?: { at: number; status: Status }[];
  /** Заказ перенесён из переписок Instagram (userId тогда условный, не Telegram) */
  source?: 'ig';
  /** Что в перенесённом заказе нужно проверить Алие; пусто — проверено */
  check?: string[];
  /** Доход Алии с заказа в батах, если известен точно (из её таблицы); иначе считается по сумме */
  incomeThb?: number;
}
interface Awaiting { kind: 'price' | 'track'; id: number }

export interface OrdersDeps {
  bot: Bot<Context>;
  store: GuardStore;
  now: () => number;
  log: (...a: unknown[]) => void;
  /** Куда слать карточки заказов (личка Алии с ботом) */
  ownerChat: () => Promise<number | null>;
  /** Может ли человек вести заказы (Алия, Ильдар) */
  canManage: (userId: number) => Promise<boolean>;
  /** Все, кому можно прислать код входа в CRM (Алия, TRUSTED_IDS) */
  adminChats?: () => Promise<number[]>;
  pricing?: Pricing;
  /** Реквизиты для оплаты, если заданы: бот покажет их вместе с суммой */
  paymentDetails?: string;
  fetch?: typeof fetch;
}

const DAY = 24 * 3600_000;
const ORDER_TTL = 400 * DAY, CART_TTL = 7 * DAY, AWAIT_TTL = DAY;
const MAX_ITEMS = 30;
const URL_RE = /https?:\/\/[^\s<>"']+/gi;

export const STATUS_TITLES: Record<Status, string> = {
  new: '🆕 ждёт проверки', priced: '💰 сумма отправлена', paid_claimed: '💳 клиент отметил оплату', paid: '✅ оплачен',
  bought: '🛍 выкуплен', shipped: '📦 отправлен', cancelled: '❌ отменён',
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const site = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'ссылка'; } };

function itemLine(it: Item, i: number) {
  const what = it.url ? `<a href="${esc(it.url)}">${esc(site(it.url))}</a>` : it.photo ? 'товар со скриншота' : 'товар';
  const parts = [it.note && esc(it.note), it.thb && fmtThb(it.thb)].filter(Boolean);
  return `${i + 1}. ${what}${parts.length ? ` — ${parts.join(', ')}` : ''}`;
}

export function registerOrders(d: OrdersDeps) {
  const { bot, store, now, log } = d;
  const pricing = d.pricing ?? DEFAULT_PRICING;
  const priv = bot.chatType('private');

  const getCart = async (uid: number) => (await store.get<Cart>(`ord:cart:${uid}`, now())) ?? { items: [] };
  const saveCart = (uid: number, c: Cart) => store.set(`ord:cart:${uid}`, c, now() + CART_TTL);
  const getOrder = (id: number) => store.get<Order>(`ord:${id}`, now());
  const saveOrder = (o: Order) => store.set(`ord:${o.id}`, o, now() + ORDER_TTL);
  const setStatus = (o: Order, status: Status) => { o.status = status; (o.history ??= []).push({ at: now(), status }); };

  async function openIds(): Promise<number[]> { return (await store.get<number[]>('ord:open', now())) ?? []; }
  async function setOpen(id: number, open: boolean) {
    const ids = (await openIds()).filter(x => x !== id);
    if (open) ids.push(id);
    await store.set('ord:open', ids, now() + ORDER_TTL);
  }

  // ---------- Клиент ----------

  const HELLO = 'Здравствуйте! Я принимаю заказы для Алии 🛍\n\n'
    + 'Пришлите ссылку на товар с любого сайта (Uniqlo, Zara, H&M, Lazada и другие) или скриншот, '
    + 'потом напишите размер, цвет и количество. Можно несколько товаров подряд.\n\n'
    + 'Алия проверит наличие и пришлёт точную сумму. С вопросами пишите Алии в личные сообщения.';

  function cartView(c: Cart) {
    const lines = c.items.map(itemLine);
    const known = c.items.every(i => i.thb);
    const total = c.items.reduce((s, i) => s + (i.thb ?? 0), 0);
    const est = known && total
      ? `\n\nПримерно <b>${fmtRub(priceRub(total, pricing))}</b> без доставки. Точную сумму подтвердит Алия.`
      : '\n\nСумму посчитает Алия, когда проверит наличие.';
    const kb = new InlineKeyboard().text('✅ Отправить Алие', 'ord:submit').row().text('🗑 Очистить', 'ord:clear');
    return { text: `<b>Ваш заказ</b>\n\n${lines.join('\n')}${est}\n\nЕщё товар? Просто пришлите следующую ссылку или скриншот.`, kb };
  }

  async function showCart(ctx: Context, c: Cart) {
    const v = cartView(c);
    await ctx.reply(v.text, { parse_mode: 'HTML', reply_markup: v.kb, link_preview_options: { is_disabled: true } });
  }

  const ASK_NOTE = 'Напишите размер, цвет и количество. Если видите цену на сайте, добавьте её в батах, например: «M, чёрный, 1 шт, 990 бат».';

  async function addItems(ctx: Context, uid: number, items: Item[]) {
    const c = await getCart(uid);
    if (c.items.length + items.length > MAX_ITEMS) return ctx.reply(`В одном заказе можно до ${MAX_ITEMS} товаров. Отправьте этот заказ Алие и начните новый.`);
    c.items.push(...items);
    const needNote = items.some(i => !i.note);
    c.awaitingNote = needNote;
    await saveCart(uid, c);
    if (needNote) return ctx.reply(ASK_NOTE);
    return showCart(ctx, c);
  }

  priv.command(['start', 'order'], async ctx => {
    if (await d.canManage(ctx.from.id)) {
      return ctx.reply(HELLO + '\n\nВам, как администратору, сюда приходят карточки заказов. Список открытых: /orders');
    }
    return ctx.reply(HELLO);
  });

  // Перенос заказов из переписок: Алия или Ильдар присылают боту файл orders….json (тот же, что на странице CRM «Перенос заказов»)
  priv.on('message:document', async (ctx, next) => {
    const doc = ctx.message.document;
    if (!/\.json$/i.test(doc.file_name ?? '') || !await actions.canEnter(ctx.from.id)) return next();
    if ((doc.file_size ?? 0) > 5_000_000) return ctx.reply('Файл слишком большой (больше 5 МБ).');
    let data: { orders?: unknown[] } | null = null;
    try {
      const f = await ctx.api.getFile(doc.file_id);
      const res = await (d.fetch ?? fetch)(`https://api.telegram.org/file/bot${bot.token}/${f.file_path}`);
      data = await res.json() as { orders?: unknown[] };
    } catch (err) { log('CRM: файл заказов не прочитан', (err as Error).message); }
    if (!Array.isArray(data?.orders) || !data.orders.length) return ctx.reply('Не похоже на файл заказов: в нём нет списка orders.');
    const r = await importOrders({ store, now } as CrmDeps, data.orders as Parameters<typeof importOrders>[1]);
    return ctx.reply(`📥 Перенесено в CRM: ${r.added} заказов, уже были: ${r.skipped}. С пометкой ⚠️ «Проверить»: ${r.check}. Сумма, статус или товары у них найдены автоматически по переписке, проверьте их в CRM → Заказы → «⚠️ Проверить».`);
  });

  priv.on('message:photo', async ctx => {
    const photo = ctx.msg.photo.at(-1)!.file_id;
    const caption = ctx.msg.caption?.trim() ?? '';
    const url = caption.match(URL_RE)?.[0];
    const note = caption.replace(URL_RE, '').trim() || undefined;
    await addItems(ctx, ctx.from.id, [{ photo, url, note, thb: note ? findThb(note) ?? undefined : undefined }]);
  });

  priv.on('message:text', async (ctx, next) => {
    const text = ctx.msg.text.trim();
    if (text.startsWith('/')) return next();
    const chatId = ctx.chat.id;

    // Алия отвечает на «укажите сумму» или «трек-номер»
    const wait = await store.get<Awaiting>(`ord:await:${chatId}`, now());
    if (wait && await d.canManage(ctx.from.id)) return onAdminReply(ctx, wait, text);

    const uid = ctx.from.id;
    const urls = text.match(URL_RE) ?? [];
    if (urls.length) {
      const note = text.replace(URL_RE, '').trim() || undefined;
      const thb = note ? findThb(note) ?? undefined : undefined;
      // Несколько ссылок в одном сообщении: общая подпись относится к каждой
      return addItems(ctx, uid, urls.map(url => ({ url, note, thb: urls.length === 1 ? thb : undefined })));
    }
    const c = await getCart(uid);
    if (c.items.length && (c.awaitingNote || text.length <= 200)) {
      const last = c.items.at(-1)!;
      last.note = last.note ? `${last.note}; ${text}` : text;
      last.thb = findThb(last.note) ?? last.thb;
      c.awaitingNote = false;
      await saveCart(uid, c);
      return showCart(ctx, c);
    }
    return next();
  });

  bot.callbackQuery('ord:clear', async ctx => {
    await store.del(`ord:cart:${ctx.from.id}`);
    await ctx.answerCallbackQuery({ text: 'Корзина очищена' });
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    await ctx.reply('Корзина пуста. Пришлите ссылку или скриншот, чтобы начать новый заказ.');
  });

  bot.callbackQuery('ord:submit', async ctx => {
    const from = ctx.from;
    const c = await getCart(from.id);
    if (!c.items.length) return ctx.answerCallbackQuery({ text: 'Корзина пуста' });
    const id = ((await store.get<number>('ord:seq', now())) ?? 0) + 1;
    await store.set('ord:seq', id, now() + 10 * 365 * DAY);
    const order: Order = {
      id, userId: from.id, name: [from.first_name, from.last_name].filter(Boolean).join(' ') || 'Клиент',
      username: from.username, items: c.items, status: 'new', createdAt: now(), history: [{ at: now(), status: 'new' }],
    };
    await saveOrder(order);
    await setOpen(id, true);
    await store.del(`ord:cart:${from.id}`);
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    await ctx.reply(`Заказ №${id} отправлен Алие ✅\nОна проверит наличие и пришлёт сюда точную сумму.`);
    await sendCard(order);
  });

  bot.callbackQuery(/^ord:paidclaim:(\d+)$/, async ctx => {
    const o = await getOrder(Number(ctx.match[1]));
    if (!o || o.userId !== ctx.from.id) return ctx.answerCallbackQuery({ text: 'Заказ не найден' });
    if (o.status !== 'priced') return ctx.answerCallbackQuery({ text: 'Уже отмечено' });
    setStatus(o, 'paid_claimed');
    await saveOrder(o);
    await ctx.answerCallbackQuery({ text: 'Спасибо! Алия проверит оплату' });
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    await ctx.reply(`Спасибо! Алия проверит оплату заказа №${o.id} и напишет, когда выкупит.`);
    await updateCard(o, `💳 Клиент отметил оплату заказа №${o.id}. Проверьте поступление.`);
  });

  // ---------- Алия ----------

  function cardText(o: Order) {
    const who = `<a href="tg://user?id=${o.userId}">${esc(o.name)}</a>${o.username ? ` (@${esc(o.username)})` : ''}`;
    const sum = o.rub ? `\nСумма: <b>${fmtRub(o.rub)}</b>${o.thb ? ` (${fmtThb(o.thb)} по сайту)` : ''}` : '';
    const track = o.track ? `\nТрек: <code>${esc(o.track)}</code>` : '';
    return `<b>Заказ №${o.id}</b> · ${STATUS_TITLES[o.status]}\nКлиент: ${who}\n\n${o.items.map(itemLine).join('\n')}${sum}${track}`;
  }

  function cardKb(o: Order) {
    const kb = new InlineKeyboard();
    if (o.status === 'new') kb.text('💰 Указать сумму', `ord:price:${o.id}`).text('❌ Нет в наличии', `ord:na:${o.id}`);
    if (o.status === 'priced' || o.status === 'paid_claimed') kb.text('✅ Оплата получена', `ord:paid:${o.id}`).row().text('✏️ Другая сумма', `ord:price:${o.id}`).text('❌ Отменить', `ord:cancel:${o.id}`);
    if (o.status === 'paid') kb.text('🛍 Выкуплено', `ord:bought:${o.id}`).text('❌ Отменить', `ord:cancel:${o.id}`);
    if (o.status === 'bought') kb.text('📦 Отправлено', `ord:ship:${o.id}`);
    return kb;
  }

  async function sendCard(o: Order) {
    const chat = await d.ownerChat();
    if (!chat) { log('Заказы: некуда отправить карточку, Алия ещё не подключена', o.id); return; }
    for (const [i, it] of o.items.entries()) {
      if (it.photo) await bot.api.sendPhoto(chat, it.photo, { caption: `Заказ №${o.id}, товар ${i + 1}` }).catch(err => log('Заказы: фото', (err as Error).message));
    }
    const card = await bot.api.sendMessage(chat, cardText(o), { parse_mode: 'HTML', reply_markup: cardKb(o), link_preview_options: { is_disabled: true } });
    o.cardId = card.message_id;
    o.cardChat = chat;
    await saveOrder(o);
  }

  /** Обновить карточку у Алии; note — короткое уведомление отдельным сообщением, чтобы она его заметила */
  async function updateCard(o: Order, note?: string) {
    if (o.cardId && o.cardChat) {
      await bot.api.editMessageText(o.cardChat, o.cardId, cardText(o), { parse_mode: 'HTML', reply_markup: cardKb(o), link_preview_options: { is_disabled: true } })
        .catch(() => {});
    }
    if (note && o.cardChat) await bot.api.sendMessage(o.cardChat, note, { reply_parameters: o.cardId ? { message_id: o.cardId, allow_sending_without_reply: true } : undefined }).catch(() => {});
  }

  const toClient = async (o: Order, text: string, kb?: InlineKeyboard) => o.source === 'ig' || o.userId < 0 ? undefined : // заказ из переписок Instagram: клиенту в Telegram не пишем
    bot.api.sendMessage(o.userId, text, { parse_mode: 'HTML', reply_markup: kb, link_preview_options: { is_disabled: true } })
      .catch(err => log('Заказы: клиенту не доставлено', o.id, (err as Error).message));

  async function adminOrder(ctx: Context & { match: RegExpMatchArray | string | undefined }) {
    if (!ctx.from || !await d.canManage(ctx.from.id) && ctx.from.id !== await d.ownerChat()) {
      await ctx.answerCallbackQuery({ text: 'Это кнопка для Алии' });
      return null;
    }
    const o = await getOrder(Number((ctx.match as RegExpMatchArray)[1]));
    if (!o) { await ctx.answerCallbackQuery({ text: 'Заказ не найден' }); return null; }
    return o;
  }

  async function ask(ctx: Context, o: Order, kind: Awaiting['kind'], prompt: string) {
    const chat = ctx.chat!.id;
    await store.set(`ord:await:${chat}`, { kind, id: o.id } satisfies Awaiting, now() + AWAIT_TTL);
    await ctx.answerCallbackQuery();
    await ctx.reply(prompt, { reply_markup: { force_reply: true, input_field_placeholder: kind === 'price' ? 'например 1490' : 'трек-номер' } });
  }

  bot.callbackQuery(/^ord:price:(\d+)$/, async ctx => {
    const o = await adminOrder(ctx);
    if (o) await ask(ctx, o, 'price', `Заказ №${o.id}: напишите сумму по сайту в батах за весь заказ, например «1490». Бот сам посчитает рубли (× ${(pricing.thbRub * (1 + pricing.commissionPct / 100)).toFixed(1).replace('.', ',')}). Можно сразу в рублях: «5800 ₽».`);
  });

  bot.callbackQuery(/^ord:ship:(\d+)$/, async ctx => {
    const o = await adminOrder(ctx);
    if (o) await ask(ctx, o, 'track', `Заказ №${o.id}: пришлите трек-номер посылки.`);
  });

  // Действия с заказом: одни и те же для кнопок в Telegram и для приложения CRM. Возвращают текст ошибки или null.
  async function doPrice(o: Order, text: string): Promise<string | null> {
    const a = parseAmount(text);
    if (!a) return 'Не понял сумму. Напишите число в батах, например «1490», или в рублях: «5800 ₽».';
    o.thb = a.thb;
    o.rub = a.rub ?? priceRub(a.thb!, pricing);
    setStatus(o, 'priced');
    await saveOrder(o);
    const pay = d.paymentDetails ? `\n\nОплата:\n${esc(d.paymentDetails)}` : '\n\nРеквизиты для оплаты пришлёт Алия.';
    await toClient(o, `Алия проверила заказ №${o.id} ✅\n\nСумма: <b>${fmtRub(o.rub)}</b> без доставки.\n`
      + `Заказ оформляется по 100% предоплате. Доставка считается по весу и оплачивается после получения трек-номера.${pay}`,
    new InlineKeyboard().text('✅ Я оплатил(а)', `ord:paidclaim:${o.id}`));
    await updateCard(o);
    return null;
  }

  async function doShip(o: Order, track: string): Promise<string | null> {
    if (!track.trim()) return 'Нужен трек-номер.';
    o.track = track.trim().slice(0, 100);
    setStatus(o, 'shipped');
    await saveOrder(o);
    await setOpen(o.id, false);
    const cdek = /^\d{8,14}$/.test(o.track) ? `\nОтследить: https://www.cdek.ru/ru/tracking?order_id=${o.track}` : '';
    await toClient(o, `Заказ №${o.id} отправлен 📦\nТрек-номер: <code>${esc(o.track)}</code>${cdek}\n\nСпасибо, что заказываете у Алии ❤️`);
    await updateCard(o);
    return null;
  }

  const STEPS = {
    paid: { from: ['priced', 'paid_claimed'], text: (o: Order) => `Оплата заказа №${o.id} получена ✅ Алия выкупает товары.` },
    bought: { from: ['paid'], text: (o: Order) => `Заказ №${o.id} выкуплен 🛍 Скоро отправим и пришлём трек-номер.` },
    na: { from: ['new'], text: (o: Order) => `К сожалению, товаров из заказа №${o.id} сейчас нет в наличии 😔 Напишите Алии, она подскажет замену.` },
    cancel: { from: ['new', 'priced', 'paid_claimed', 'paid'], text: (o: Order) => `Заказ №${o.id} отменён. Если это ошибка, напишите Алии.` },
  } satisfies Record<string, { from: Status[]; text: (o: Order) => string }>;
  type Step = keyof typeof STEPS;

  async function doStep(o: Order, step: Step): Promise<string | null> {
    if (!(STEPS[step].from as Status[]).includes(o.status)) return `Заказ уже ${STATUS_TITLES[o.status].replace(/^\S+ /, '')}.`;
    const status: Status = step === 'na' || step === 'cancel' ? 'cancelled' : step;
    setStatus(o, status);
    await saveOrder(o);
    if (status === 'cancelled') await setOpen(o.id, false);
    await toClient(o, STEPS[step].text(o));
    await updateCard(o);
    return null;
  }

  async function onAdminReply(ctx: Context, w: Awaiting, text: string) {
    const o = await getOrder(w.id);
    const chat = ctx.chat!.id;
    if (!o) { await store.del(`ord:await:${chat}`); return ctx.reply('Заказ не найден.'); }
    const err = w.kind === 'price' ? await doPrice(o, text) : await doShip(o, text);
    if (err) return ctx.reply(err);
    await store.del(`ord:await:${chat}`);
    return ctx.reply(w.kind === 'price' ? `Клиенту отправлена сумма ${fmtRub(o.rub!)} по заказу №${o.id}.` : `Трек отправлен клиенту, заказ №${o.id} закрыт.`);
  }

  const step = (name: Step) => async (ctx: Context & { match: RegExpMatchArray | string | undefined }) => {
    const o = await adminOrder(ctx);
    if (!o) return;
    const err = await doStep(o, name);
    await ctx.answerCallbackQuery({ text: err ?? STATUS_TITLES[o.status] });
  };

  bot.callbackQuery(/^ord:paid:(\d+)$/, step('paid'));
  bot.callbackQuery(/^ord:bought:(\d+)$/, step('bought'));
  bot.callbackQuery(/^ord:na:(\d+)$/, step('na'));
  bot.callbackQuery(/^ord:cancel:(\d+)$/, step('cancel'));

  priv.command('orders', async ctx => {
    if (!await d.canManage(ctx.from.id) && ctx.from.id !== await d.ownerChat()) return;
    const list: Order[] = [];
    for (const id of await openIds()) { const o = await getOrder(id); if (o) list.push(o); }
    if (!list.length) return ctx.reply('Открытых заказов нет.');
    return ctx.reply(list.map(o => `№${o.id} · ${STATUS_TITLES[o.status]} · ${esc(o.name)}${o.rub ? ` · ${fmtRub(o.rub)}` : ''}`).join('\n'), { parse_mode: 'HTML' });
  });

  /** Кнопка «CRM» слева от поля ввода в чате Алии с ботом: открывает CRM внутри Telegram одним нажатием */
  async function crmMenu(chatId: number, origin: string) {
    await bot.api.setChatMenuButton({ chat_id: chatId, menu_button: { type: 'web_app', text: 'CRM', web_app: { url: `${origin}/crm/tg` } } })
      .catch(err => log('CRM: не поставил кнопку меню', (err as Error).message));
    await store.set(`crm:menu:${chatId}`, origin, now() + 365 * DAY);
  }
  /** Поставить кнопку Алие без её действий: вызывается из cron, пока кнопки нет */
  async function ensureCrmMenu() {
    const origin = await store.get<string>('crm:origin', now());
    const chat = await d.ownerChat();
    if (!origin || !chat || await store.get<string>(`crm:menu:${chat}`, now()) === origin) return;
    await crmMenu(chat, origin);
    await bot.api.sendMessage(chat, '📊 Слева от поля ввода появилась кнопка «CRM»: там все заказы и клиенты, открывается прямо в Telegram.').catch(() => {});
  }

  // Вход в CRM: одноразовая ссылка на 15 минут, открывает CRM на 30 дней
  priv.command('crm', async ctx => {
    if (!await d.canManage(ctx.from.id) && ctx.from.id !== await d.ownerChat()) return;
    const origin = await store.get<string>('crm:origin', now());
    if (!origin) return ctx.reply('Не знаю адрес воркера. Откройте один раз https://<ваш воркер>.workers.dev/setup и повторите /crm.');
    await crmMenu(ctx.chat.id, origin);
    const t = randomId();
    await store.set(`crm:t:${t}`, { userId: ctx.from.id }, now() + LOGIN_TTL);
    return ctx.reply(`CRM: все заказы и клиенты. Открывайте кнопкой ниже или кнопкой «CRM» слева от поля ввода, она теперь всегда под рукой.\n\nЗапасная ссылка для браузера (одноразовая, 15 минут, никому не пересылайте):\n${origin}/crm/login?t=${t}`,
      { link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: '📊 Открыть CRM', web_app: { url: `${origin}/crm/tg` } }]] } });
  });

  /** API для приложения CRM */
  const actions = {
    async run(id: number, action: string, value = ''): Promise<string | null> {
      const o = await getOrder(id);
      if (!o) return 'Заказ не найден';
      if (action === 'price') return doPrice(o, value);
      if (action === 'ship') return o.status === 'bought' ? doShip(o, value) : 'Сначала отметьте «Выкуплено».';
      if (action in STEPS) return doStep(o, action as Step);
      return 'Неизвестное действие';
    },
    async canEnter(userId: number) {
      return await d.canManage(userId) || userId === await d.ownerChat() || !!(d.adminChats && (await d.adminChats()).includes(userId));
    },
    async notifyAdmins(text: string) {
      const chats = d.adminChats ? await d.adminChats() : [await d.ownerChat()].filter((x): x is number => !!x);
      for (const c of chats) await bot.api.sendMessage(c, text).catch(err => log('CRM: код не доставлен', (err as Error).message));
      return chats.length;
    },
  };

  return { getOrder, sendCard, actions, ensureCrmMenu };
}

