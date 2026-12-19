// Подборка недели «что в тренде и что выгодно привезти». Раз в неделю (воскресенье, 17:00 по Бангкоку)
// бот считает спрос по своим данным: заказы в CRM и о каких брендах и вещах спрашивают в личке
// (только счётчики тем, без текста сообщений), берёт цены, которые Ильдар или Алия записали командой
// «/trends цена …», считает цену у Алии по формуле заказов и выгоду для клиента, а Claude пишет короткую
// подборку. Кому: TRENDS_TO (по умолчанию только TRUSTED_IDS, то есть Ильдару). Wordstat и каталог
// Uniqlo добавятся следующими шагами.
import Anthropic from '@anthropic-ai/sdk';
import type { Bot, Context } from 'grammy';
import { DEFAULT_MODEL } from '../assistant/brain.ts';
import type { Order } from '../orders/orders.ts';
import { DEFAULT_PRICING, priceRub, type Pricing } from '../orders/pricing.ts';
import type { GuardStore } from '../store.ts';

const HOUR = 3600_000, DAY = 24 * HOUR;

/** Темы, которые считаем в заказах и в личке. Порядок не важен, одно сообщение может задеть несколько */
export const TOPICS: { key: string; title: string; re: RegExp }[] = [
  { key: 'uniqlo', title: 'Uniqlo', re: /uniqlo|юникло|юникл[оа]|униклo|уникло/i },
  { key: 'zara', title: 'Zara', re: /zara|(?<![а-яё])зар[аеуы](?![а-яё])/i },
  { key: 'hm', title: 'H&M', re: /h\s?&\s?m\b|hm\.com|эйч\s?энд\s?эм/i },
  { key: 'labubu', title: 'Labubu / Pop Mart', re: /labubu|лабубу|pop\s?mart|попмарт|поп\s?март/i },
  { key: 'adidas', title: 'Adidas', re: /adidas|адидас/i },
  { key: 'nike', title: 'Nike', re: /nike|найк/i },
  { key: 'newbalance', title: 'New Balance', re: /new\s?balance|нью\s?баланс|\bnb\s?\d{3}/i },
  { key: 'chanel', title: 'Chanel', re: /chanel|шанел/i },
  { key: 'ck', title: 'Charles & Keith', re: /charles\s?(&|and)?\s?keith|чарльз/i },
  { key: 'cos', title: 'COS', re: /\bcos\b|cos\.com|cosstores/i },
  { key: 'puffer', title: 'пуховики и парки', re: /пухов|(?<![а-яё])парк(а|и|у|ой)(?![а-яё])|pufftech|down\s?jacket|ultra\s?light\s?down/i },
  { key: 'jacket', title: 'куртки', re: /куртк|ветровк|бомбер|jacket/i },
  { key: 'fleece', title: 'флис', re: /флис|fleece/i },
  { key: 'thermal', title: 'термобельё, Heattech', re: /heattech|хиттек|хитек|термо/i },
  { key: 'knit', title: 'свитера и кардиганы', re: /свитер|кардиган|джемпер|трикотаж|cardigan|sweater/i },
  { key: 'jeans', title: 'джинсы', re: /джинс|jeans/i },
  { key: 'trousers', title: 'брюки', re: /брюк|штан|trousers|pants/i },
  { key: 'dress', title: 'платья и юбки', re: /плать|юбк|dress|skirt/i },
  { key: 'bag', title: 'сумки', re: /сумк|рюкзак|шоппер|\bbag\b/i },
  { key: 'shoes', title: 'обувь', re: /кроссовк|кеды|обув|ботинк|туфл|sneaker/i },
  { key: 'tees', title: 'футболки и UT', re: /футболк|\bt-?shirt|\but\b/i },
  { key: 'beauty', title: 'косметика и духи', re: /косметик|духи|парфюм|(?<![а-яё])крем(а|ы)?(?![а-яё])|масло для|сыворотк/i },
];
const TITLE = new Map(TOPICS.map(t => [t.key, t.title]));

export function topicsIn(text: string): string[] {
  return TOPICS.filter(t => t.re.test(text)).map(t => t.key);
}

/** Понедельник недели по Бангкоку: «2026-12-21» */
export function weekOf(ms: number): string {
  const t = new Date(ms + 7 * HOUR);
  const back = (t.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - back)).toISOString().slice(0, 10);
}
const bangkokDate = (ms: number) => new Date(ms + 7 * HOUR).toISOString().slice(0, 10);

/** Цена, которую записали вручную: сколько стоит в Таиланде и почём то же продают в России */
export interface PriceNote { name: string; thb: number; rubRu: number; where?: string; at: number }
export interface PricedNote extends PriceNote { aliiaRub: number; benefitPct: number }

export function withBenefit(n: PriceNote, p: Pricing = DEFAULT_PRICING): PricedNote {
  const aliiaRub = priceRub(n.thb, p);
  return { ...n, aliiaRub, benefitPct: Math.round((n.rubRu - aliiaRub) / n.rubRu * 100) };
}

/** «Пуховик PUFFTECH; 1790; 8990; POIZON» → запись. Разделитель «;» или «|» */
export function parsePriceNote(text: string, at: number): PriceNote | null {
  const parts = text.split(/[;|]/).map(s => s.trim()).filter(Boolean);
  if (parts.length < 3) return null;
  const num = (s: string) => { const n = Number(s.replace(/[\s ₽฿]|бат\w*|руб\w*|р\.?$/gi, '').replace(',', '.')); return Number.isFinite(n) && n > 0 ? n : null; };
  const thb = num(parts[1]), rubRu = num(parts[2]);
  if (!parts[0] || !thb || !rubRu) return null;
  return { name: parts[0].slice(0, 80), thb, rubRu: Math.round(rubRu), where: parts[3]?.slice(0, 40), at };
}

export type Counts = Record<string, number>;
export interface TrendsInput {
  today: string;
  orders: { week: Counts; month: Counts; weekTotal: number; monthTotal: number };
  mentions: { week: Counts; prev: Counts };
  prices: PricedNote[];
  pricing: Pricing;
}
export type Digest = (input: TrendsInput) => Promise<string>;

const fmtCounts = (c: Counts) => Object.entries(c).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${TITLE.get(k) ?? k} ${n}`).join(', ') || 'нет данных';

/** Данные для Claude простым текстом (и для теста: видно, что именно уходит в модель) */
export function describeInput(x: TrendsInput): string {
  const p = x.pricing;
  return [
    `Сегодня ${x.today}. Формула цены у Алии: баты × ${p.thbRub} + комиссия ${p.commissionPct} % (не меньше ${p.commissionMinRub} ₽ на заказ), без доставки.`,
    `Заказы за 7 дней (${x.orders.weekTotal} шт.), темы: ${fmtCounts(x.orders.week)}`,
    `Заказы за 28 дней (${x.orders.monthTotal} шт.), темы: ${fmtCounts(x.orders.month)}`,
    `О чём спрашивали в личке на этой неделе (число сообщений): ${fmtCounts(x.mentions.week)}`,
    `То же на прошлой неделе: ${fmtCounts(x.mentions.prev)}`,
    x.prices.length
      ? `Цены, записанные вручную (Таиланд → у Алии → в России, выгода для клиента):\n${x.prices.map(n => `- ${n.name}: ${n.thb} бат → ${n.aliiaRub} ₽ у Алии; в России ${n.rubRu} ₽${n.where ? ` (${n.where})` : ''}; выгода ${n.benefitPct} %`).join('\n')}`
      : 'Цен вручную пока не записали.',
  ].join('\n');
}

const SYSTEM = `Ты аналитик Алии, байера из Бангкока. Она выкупает вещи в магазинах Таиланда (больше всего Uniqlo, ещё Zara, Labubu/Pop Mart, H&M, Adidas, Nike, косметика) и отправляет русскоязычным клиентам в Россию, доставка СДЭК около 2 недель. Раз в неделю ты пишешь подборку «что в тренде и что выгодно привезти» для Ильдара (он помогает Алие с бизнесом).

Тебе дают её собственные данные: заказы, о чём спрашивают в личке, и цены, которые записали вручную, с готовым расчётом выгоды. Важно: из-за минимальной комиссии дешёвые одиночные вещи у Алии выходят дороже, чем у конкурентов; выгодны куртки, пуховики, комплекты и то, чего нет в России. Вещь с выгодой меньше 15 % не советуй возить отдельно, только в комплект.

Формат: простой текст для Telegram, по-русски, без markdown-заголовков и таблиц, до 1800 знаков.
1. Две строки «что показала неделя»: какие темы растут или падают по заказам и личке, с цифрами.
2. «Выгодно привезти»: 3–5 пунктов, по каждому — вещь, почему сейчас (цифра), цена в Таиланде, у Алии и в России, выгода. Только из записанных цен; если цен нет, так и скажи и предложи, что проверить.
3. «Тема для контента»: 1–2 идеи рилса или сторис по растущей теме.
4. «Проверить на неделе»: 2–3 вещи, цены которых стоит записать.
Учитывай сезон и даты (распродажи Uniqlo, Новый год, китайский Новый год, 14 февраля, 8 Марта, холод в России). Не выдумывай цифр, которых нет в данных, и не обещай клиентам цен.`;

export function claudeDigest(opts: { apiKey: string; model?: string; client?: Anthropic }): Digest {
  const client = opts.client ?? new Anthropic({ apiKey: opts.apiKey });
  const model = opts.model || DEFAULT_MODEL;
  return async input => {
    const response = await client.beta.messages.create({
      model,
      max_tokens: 5000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content: describeInput(input) }],
    });
    const text = response.content.find(b => b.type === 'text');
    return text && text.type === 'text' ? text.text.trim() : '';
  };
}

export interface TrendsDeps {
  bot: Bot<Context>;
  store: GuardStore;
  now: () => number;
  log: (...args: unknown[]) => void;
  digest?: Digest;
  pricing?: Pricing;
  to: 'trusted' | 'owner' | 'both' | 'off';
  trustedIds: number[];
  ownerChat: () => Promise<number | null>;
}

/** Подборка: воскресенье, 17:00 по Бангкоку (10:00 UTC), за час до контент-плана */
const SEND_DAY_UTC = 0, SEND_HOUR_UTC = 10;
const MENTIONS_TTL = 70 * DAY, PRICE_TTL = 21 * DAY, MAX_PRICES = 30;

export function createTrends(d: TrendsDeps) {
  const { store, now, log } = d;
  const pricing = d.pricing ?? DEFAULT_PRICING;
  const mKey = (week: string) => `tr:m:${week}`;

  /** Сообщение клиента в личке: прибавить счётчики тем этой недели. Текст не сохраняется */
  async function noteMessage(text: string) {
    const topics = topicsIn(text);
    if (!topics.length) return;
    const key = mKey(weekOf(now()));
    const c = (await store.get<Counts>(key, now())) ?? {};
    for (const t of topics) c[t] = (c[t] ?? 0) + 1;
    await store.set(key, c, now() + MENTIONS_TTL);
  }

  async function prices(): Promise<PriceNote[]> {
    return ((await store.get<PriceNote[]>('tr:prices', now())) ?? []).filter(n => now() - n.at < PRICE_TTL);
  }
  async function savePrices(list: PriceNote[]) { await store.set('tr:prices', list.slice(-MAX_PRICES), now() + PRICE_TTL); }

  async function orderCounts() {
    const seq = (await store.get<number>('ord:seq', now())) ?? 0;
    const keys = Array.from({ length: Math.min(seq, 400) }, (_, i) => `ord:${seq - i}`);
    const map = await store.getMany<Order>(keys, now());
    const week: Counts = {}, month: Counts = {};
    let weekTotal = 0, monthTotal = 0;
    for (const o of map.values()) {
      if (o.status === 'cancelled') continue;
      const age = now() - o.createdAt;
      if (age > 28 * DAY || age < 0) continue;
      const text = o.items.map(i => `${i.url ?? ''} ${i.note ?? ''}`).join(' ');
      const topics = topicsIn(text);
      monthTotal++;
      for (const t of topics) month[t] = (month[t] ?? 0) + 1;
      if (age <= 7 * DAY) { weekTotal++; for (const t of topics) week[t] = (week[t] ?? 0) + 1; }
    }
    return { week, month, weekTotal, monthTotal };
  }

  async function collect(): Promise<TrendsInput> {
    const thisWeek = weekOf(now()), prevWeek = weekOf(now() - 7 * DAY);
    const m = await store.getMany<Counts>([mKey(thisWeek), mKey(prevWeek)], now());
    return {
      today: bangkokDate(now()),
      orders: await orderCounts(),
      mentions: { week: m.get(mKey(thisWeek)) ?? {}, prev: m.get(mKey(prevWeek)) ?? {} },
      prices: (await prices()).map(n => withBenefit(n, pricing)).sort((a, b) => b.benefitPct - a.benefitPct),
      pricing,
    };
  }

  async function recipients(): Promise<number[]> {
    const to = new Set<number>();
    if (d.to === 'trusted' || d.to === 'both') d.trustedIds.forEach(id => to.add(id));
    if (d.to === 'owner' || d.to === 'both') { const o = await d.ownerChat(); if (o) to.add(o); }
    return [...to];
  }

  async function send(chatIds?: number[]): Promise<boolean> {
    if (!d.digest) return false;
    const to = chatIds ?? await recipients();
    if (!to.length) { log('Тренды: подборку некому отправить (TRUSTED_IDS пуст?)'); return false; }
    const text = await d.digest(await collect());
    if (!text) return false;
    for (const chat of to) await d.bot.api.sendMessage(chat, `🔥 Подборка недели: тренды и что выгодно привезти\n\n${text}`, { link_preview_options: { is_disabled: true } })
      .catch(err => log('Тренды: не отправил', chat, (err as Error).message));
    return true;
  }

  /** Вызывается из cron раз в минуту: воскресная подборка и задачи из команды /trends */
  async function run() {
    const tasks = (await store.get<number[]>('tr:tasks', now())) ?? [];
    if (tasks.length) {
      await store.del('tr:tasks');
      for (const chat of tasks) {
        try { if (!await send([chat])) await d.bot.api.sendMessage(chat, 'Не получилось собрать подборку, попробуйте позже.'); }
        catch (err) { log('Тренды: ошибка', (err as Error).message); await d.bot.api.sendMessage(chat, `Не получилось: ${(err as Error).message}`).catch(() => {}); }
      }
    }
    if (!d.digest || d.to === 'off') return;
    const t = new Date(now());
    if (t.getUTCDay() !== SEND_DAY_UTC || t.getUTCHours() !== SEND_HOUR_UTC) return;
    const key = `tr:sent:${bangkokDate(now())}`;
    if (await store.get(key, now())) return;
    await store.set(key, 1, now() + 8 * DAY);
    try { await send(); } catch (err) { log('Тренды: ошибка подборки', (err as Error).message); }
  }

  const HELP = [
    'Подборка недели: что в тренде и что выгодно привезти.',
    '',
    '/trends — собрать подборку сейчас (придёт через 1–2 минуты)',
    '/trends цена Название; баты; цена в России ₽; где — записать цену, например:',
    '/trends цена Пуховик PUFFTECH женский; 1790; 8990; POIZON',
    '/trends цены — что записано и какая выгода',
    '/trends убрать 2 — удалить запись по номеру',
    '',
    'Цены хранятся 3 недели. Выгода считается без доставки.',
  ].join('\n');

  d.bot.chatType('private').command('trends', async ctx => {
    // Первые недели подборка только для доверенных (Ильдар), Алия её пока не видит
    if (!d.trustedIds.includes(ctx.from.id)) return;
    const arg = (ctx.match ?? '').trim();
    if (/^(помощь|help|\?)$/i.test(arg)) return ctx.reply(HELP);
    const priceArg = arg.match(/^цена\s+(.+)$/is);
    if (priceArg) {
      const n = parsePriceNote(priceArg[1], now());
      if (!n) return ctx.reply('Не понял. Формат: /trends цена Название; баты; цена в России ₽; где\nНапример: /trends цена Пуховик PUFFTECH; 1790; 8990; POIZON');
      const list = (await prices()).filter(x => x.name.toLowerCase() !== n.name.toLowerCase());
      list.push(n);
      await savePrices(list);
      const p = withBenefit(n, pricing);
      return ctx.reply(`Записал: ${p.name}\nТаиланд ${p.thb} бат → у Алии ${p.aliiaRub} ₽ (без доставки); в России ${p.rubRu} ₽${p.where ? `, ${p.where}` : ''}\nВыгода для клиента: ${p.benefitPct} %${p.benefitPct < 15 ? ' — мало, только в комплект' : ''}`);
    }
    if (/^цены$/i.test(arg)) {
      const list = (await prices()).map(n => withBenefit(n, pricing));
      if (!list.length) return ctx.reply('Цен пока нет.\n\n' + HELP);
      return ctx.reply(['Записанные цены (Таиланд → у Алии → в России):', ...list.map((p, i) => `${i + 1}. ${p.name}: ${p.thb} бат → ${p.aliiaRub} ₽ → ${p.rubRu} ₽${p.where ? ` (${p.where})` : ''}, выгода ${p.benefitPct} %`)].join('\n'));
    }
    const del = arg.match(/^(убрать|удалить)\s+(\d+)$/i);
    if (del) {
      const list = await prices();
      const i = Number(del[2]) - 1;
      if (!list[i]) return ctx.reply('Нет записи с таким номером. Список: /trends цены');
      const [gone] = list.splice(i, 1);
      await savePrices(list);
      return ctx.reply(`Удалил: ${gone.name}`);
    }
    if (arg) return ctx.reply(HELP);
    if (!d.digest) return ctx.reply('Подборка не настроена: нужен секрет ANTHROPIC_API_KEY.');
    // Claude думает дольше 10 секунд, которые ждёт Телеграм: ставим в очередь, выполнит cron
    const tasks = (await store.get<number[]>('tr:tasks', now())) ?? [];
    if (!tasks.includes(ctx.chat.id)) tasks.push(ctx.chat.id);
    await store.set('tr:tasks', tasks.slice(-10), now() + DAY);
    return ctx.reply('Собираю подборку, пришлю через 1–2 минуты.');
  });

  return { noteMessage, collect, run };
}
