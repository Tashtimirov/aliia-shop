import { Bot, type BotConfig, type Context, InlineKeyboard } from 'grammy';
import type { ChatPermissions, Message, User } from 'grammy/types';
import type { Config } from './config.ts';
import { dmSpamReason, extractMentions, extractUrls, findPhone, fingerprint, isAllowedUrl, type Entity } from './filters.ts';
import type { GuardStore } from './store.ts';
import { createAssistant, MODE_TITLES, MODES, type Mode } from './assistant/assistant.ts';
import { claudeBrain, type Think, type Turn } from './assistant/brain.ts';
import { claudeLessons, createLearning, type Suggest } from './assistant/learning.ts';
import { runSealedImport } from './orders/sealed.ts';
import { registerOrders, STATUS_TITLES, type Order } from './orders/orders.ts';
import { DEFAULT_PRICING, findThb, fmtThb, priceRub } from './orders/pricing.ts';
import { createContent } from './content/content.ts';
import { claudeReview, type Review } from './content/review.ts';
import { claudePlan, type Plan } from './content/plan.ts';
import { claudeDigest, createTrends, type Digest } from './content/trends.ts';
import { sendImage, fetchHistory, fetchMedia, fetchRecentPairs, fetchProfile, replyToComment, sendText as sendInstagram, type IgComment, type IgMessage } from './instagram.ts';

export interface Deps {
  config: Config;
  store: GuardStore;
  now?: () => number;
  log?: (...args: unknown[]) => void;
  /** ИИ-помощник (в тестах подменяется). По умолчанию Claude, если задан ANTHROPIC_API_KEY */
  think?: Think;
  /** Предложения дополнений к базе по правкам Алии (в тестах подменяется) */
  suggest?: Suggest;
  /** Разбор публикаций Instagram (в тестах подменяется). По умолчанию Claude */
  review?: Review;
  /** Контент-план на неделю (в тестах подменяется). По умолчанию Claude */
  plan?: Plan;
  /** Подборка трендов недели (в тестах подменяется). По умолчанию Claude */
  digest?: Digest;
  /** fetch для запросов к Instagram (в тестах подменяется) */
  fetch?: typeof fetch;
}

const CAPTCHA_EMOJI = ['🍌', '🍎', '🍉', '🍓', '🥥', '🍍', '🥭', '🍋'];
const NOTICE_TTL_MS = 30_000;
const ADMIN_CACHE_MS = 10 * 60_000;
const MUTED: ChatPermissions = {
  can_send_messages: false, can_send_audios: false, can_send_documents: false, can_send_photos: false,
  can_send_videos: false, can_send_video_notes: false, can_send_voice_notes: false, can_send_polls: false,
  can_send_other_messages: false, can_add_web_page_previews: false, can_invite_users: false,
  can_change_info: false, can_pin_messages: false, can_manage_topics: false,
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const who = (u: User) => `<a href="tg://user?id=${u.id}">${esc(u.first_name || 'Участник')}</a>`;

interface Pending { answer: string; messageId?: number }
const DAY_MS = 24 * 3600_000;

export function createBot(deps: Deps, botConfig?: BotConfig<Context>) {
  const { config, store } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console.log;
  const bot = new Bot(config.token, botConfig);

  // Кэши в памяти: при потере просто ещё раз спросим Телеграм
  const admins = new Map<number, { ids: Set<number>; at: number }>();
  const publicChats = new Map<string, boolean>();
  const key = (chatId: number, userId: number) => `${chatId}:${userId}`;

  const guarded = (chatId: number) => !config.groupIds.length || config.groupIds.includes(chatId);

  async function isAdmin(chatId: number, userId: number): Promise<boolean> {
    if (config.trustedIds.includes(userId)) return true;
    let entry = admins.get(chatId);
    if (!entry || now() - entry.at > ADMIN_CACHE_MS) {
      try {
        const list = await bot.api.getChatAdministrators(chatId);
        entry = { ids: new Set(list.map(a => a.user.id)), at: now() };
        admins.set(chatId, entry);
      } catch (err) {
        log('Не удалось получить список админов', chatId, (err as Error).message);
        return false;
      }
    }
    return entry.ids.has(userId);
  }

  /** @username — это публичный канал или группа (реклама), а не человек? */
  async function isPublicChat(username: string): Promise<boolean> {
    const cached = publicChats.get(username);
    if (cached !== undefined) return cached;
    let result = false;
    try {
      const chat = await bot.api.getChat('@' + username);
      result = chat.type !== 'private';
    } catch {
      result = false; // людей по нику бот найти не может: это обычное упоминание участника
    }
    publicChats.set(username, result);
    return result;
  }

  async function notice(chatId: number, html: string) {
    try {
      const m = await bot.api.sendMessage(chatId, html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
      await store.addJob(now() + NOTICE_TTL_MS, 'delete', { chatId, messageId: m.message_id });
    } catch (err) {
      log('Не удалось отправить уведомление', (err as Error).message);
    }
  }

  const del = (chatId: number, messageId: number) => bot.api.deleteMessage(chatId, messageId).catch(() => {});
  const kick = async (chatId: number, userId: number) => {
    await bot.api.banChatMember(chatId, userId).catch(() => {});
    await bot.api.unbanChatMember(chatId, userId, { only_if_banned: true }).catch(() => {});
  };
  const mute = (chatId: number, userId: number, minutes: number) =>
    bot.api.restrictChatMember(chatId, userId, MUTED, { until_date: Math.floor(now() / 1000) + minutes * 60 }).catch(() => {});
  async function unmute(chatId: number, userId: number) {
    const chat = await bot.api.getChat(chatId).catch(() => null);
    const perms: ChatPermissions = chat?.permissions ?? { can_send_messages: true, can_send_audios: true,
      can_send_documents: true, can_send_photos: true, can_send_videos: true, can_send_video_notes: true,
      can_send_voice_notes: true, can_send_polls: true, can_send_other_messages: true, can_add_web_page_previews: true };
    await bot.api.restrictChatMember(chatId, userId, perms, { use_independent_chat_permissions: true }).catch(() => {});
  }

  // Тип каждого обновления в журнал (без текста сообщений): помогает понять, что доходит до бота
  bot.use((ctx, next) => { log('update', Object.keys(ctx.update).filter(k => k !== 'update_id').join(',')); return next(); });

  // ---------- Личка Алии через Telegram Business ----------
  // Стоит первым: сообщения из лички Алии не должны попасть в обработчики команд и группы.
  // Алия сама подключает бота: Настройки → Telegram Business → Чат-боты. Бот видит только чаты,
  // которые она выбрала (лучше «Не-контакты»), удаляет явный спам и пересылает ей, что удалил.

  interface Biz { ownerId: number; ownerChatId: number; canDelete: boolean; canReply?: boolean; enabled: boolean }
  const bizKey = (id: string) => `biz:${id}`;

  async function getBiz(id: string): Promise<Biz | null> {
    const cached = await store.get<Biz>(bizKey(id), now());
    if (cached) return cached;
    try {
      const c = await bot.api.getBusinessConnection(id);
      const biz: Biz = { ownerId: c.user.id, ownerChatId: c.user_chat_id, canDelete: !!c.rights?.can_delete_all_messages, canReply: !!c.rights?.can_reply, enabled: c.is_enabled };
      await store.set(bizKey(id), biz, now() + DAY_MS);
      await store.set(`owner:${biz.ownerId}`, 1, now() + 365 * DAY_MS);
      if (biz.enabled) await store.set('as:ownerchat', biz.ownerChatId, now() + 365 * DAY_MS);
      return biz;
    } catch (err) {
      log('Не удалось получить бизнес-подключение', (err as Error).message);
      return null;
    }
  }

  bot.on('business_connection', async ctx => {
    const c = ctx.businessConnection;
    const biz: Biz = { ownerId: c.user.id, ownerChatId: c.user_chat_id, canDelete: !!c.rights?.can_delete_all_messages, canReply: !!c.rights?.can_reply, enabled: c.is_enabled };
    await store.set(bizKey(c.id), biz, now() + DAY_MS);
    await store.set(`owner:${biz.ownerId}`, 1, now() + 365 * DAY_MS);
    if (c.is_enabled) await store.set('as:ownerchat', biz.ownerChatId, now() + 365 * DAY_MS);
    log('Бизнес-подключение', c.user.id, c.is_enabled ? 'включено' : 'выключено', biz.canDelete ? 'может удалять' : 'без права удаления');
    if (!c.is_enabled) return;
    const text = biz.canDelete
      ? '🛡 Я подключён к вашей личке. Буду удалять явный спам от незнакомцев и присылать сюда, что удалил. Обычные сообщения, ссылки на товары и номера телефонов не трогаю.'
      : '⚠️ Я подключён, но без права удалять сообщения. Включите его: Настройки → Telegram Business → Чат-боты → @' + bot.botInfo.username + ' → разрешить «Удалять сообщения».';
    await bot.api.sendMessage(biz.ownerChatId, text).catch(() => {});
    if (assistant && !biz.canReply) {
      await bot.api.sendMessage(biz.ownerChatId, '✍️ Чтобы помощник мог отвечать клиентам, разрешите боту «Отвечать на сообщения»: Настройки → Telegram Business → Чат-боты → @' + bot.botInfo.username + '.').catch(() => {});
    }
  });

  bot.on(['business_message', 'edited_business_message'], async ctx => {
    const msg = ctx.businessMessage ?? ctx.editedBusinessMessage;
    const connId = msg?.business_connection_id;
    if (!msg || !connId || !msg.from) return;
    const biz = await getBiz(connId);
    log('Сообщение в личке', { from: msg.from.id, owner: biz?.ownerId, enabled: biz?.enabled, canDelete: biz?.canDelete });
    if (!biz?.enabled) return;
    if (msg.from.id === biz.ownerId) { // свои сообщения Алии не проверяем, но помощник должен знать, что она отвечает сама
      if (assistant && !msg.sender_business_bot && !ctx.editedBusinessMessage) {
        await ownReply(chatKey(connId, msg.chat.id), msg.text ?? msg.caption ?? '');
      }
      return;
    }

    const text = msg.text ?? msg.caption ?? '';
    const entities = (msg.entities ?? msg.caption_entities ?? []) as Entity[];
    const allowedLinks = [...config.allowedLinks, `t.me/${bot.botInfo.username}`];
    let reason = dmSpamReason(text, entities, allowedLinks);
    const origin = msg.forward_origin;
    if (!reason && origin && (origin.type === 'channel' || origin.type === 'chat')) {
      const c = origin.type === 'channel' ? origin.chat : origin.sender_chat;
      const uname = ('username' in c ? c.username : undefined)?.toLowerCase();
      if (!(uname && config.allowedUsernames.includes(uname))) reason = 'пересылка из чужого канала';
    }
    if (!reason) {
      for (const m of extractMentions(text, entities)) {
        if (config.allowedUsernames.includes(m) || m === bot.botInfo.username?.toLowerCase()) continue;
        if (m.endsWith('bot') || await isPublicChat(m)) { reason = 'реклама чужого канала или бота'; break; }
      }
    }
    if (!reason) {
      if (ctx.businessMessage && !msg.from.is_bot) await assistTelegram(connId, biz, msg);
      return;
    }

    log('Спам в личке', msg.from.id, reason);
    let deletedOk = false;
    if (biz.canDelete) {
      deletedOk = await bot.api.deleteBusinessMessages(connId, [msg.message_id]).then(() => true, err => {
        log('Не удалось удалить сообщение в личке', (err as Error).message);
        return false;
      });
    }
    const from = msg.from;
    const name = esc([from.first_name, from.last_name].filter(Boolean).join(' ') || 'без имени');
    const head = deletedOk ? '🛡 Удалил спам в вашей личке' : '⚠️ Похоже на спам в вашей личке (удалить не смог)';
    const body = text ? `\n\n<blockquote>${esc(text.slice(0, 700))}${text.length > 700 ? '…' : ''}</blockquote>` : '';
    await bot.api.sendMessage(biz.ownerChatId,
      `${head}\nОт: <a href="tg://user?id=${from.id}">${name}</a>${from.username ? ' @' + esc(from.username) : ''}\nПричина: ${esc(reason)}${body}\n\nЕсли это был клиент, напишите ему сами.`,
      { parse_mode: 'HTML', link_preview_options: { is_disabled: true } }).catch(() => {});
  });

  // ---------- ИИ-помощник в личке Алии ----------
  // Отвечает на частые вопросы по базе ответов Алии (src/assistant/knowledge.ts), всё остальное оставляет ей.
  // Режимы: «черновики» (Алия отправляет ответ кнопкой) и «сам отвечает». Включается командой /assistant.

  const think = deps.think ?? (config.anthropicApiKey ? claudeBrain({ apiKey: config.anthropicApiKey, model: config.assistantModel }) : undefined);
  const assistant = think ? createAssistant({ store, think, now, log, defaultMode: config.assistantMode, pauseHours: config.assistantPauseHours }) : null;
  const learning = createLearning(store, now);
  const pricing = config.orderPricing ?? DEFAULT_PRICING;
  const suggest = deps.suggest ?? (config.anthropicApiKey ? claudeLessons({ apiKey: config.anthropicApiKey, model: config.assistantModel }) : undefined);
  const chatKey = (connId: string, chatId: number) => `tg:${connId}:${chatId}`;
  const igKey = (userId: string) => `ig:${userId}`;
  const ig = config.instagram;

  /** Куда отправлять ответ: личка Telegram через Business или директ Instagram */
  type Target = { kind: 'tg'; connId: string; chatId: number } | { kind: 'ig'; userId: string } | { kind: 'igc'; commentId: string };
  interface Draft { target: Target; text: string; cardId?: number; ownerChatId: number; /** вопрос клиента */ q?: string; /** расчёт по цене в батах из сообщения клиента */ calc?: number; /** заказ клиента из CRM */ orderId?: number }
  const keyOf = (t: Target) => (t.kind === 'tg' ? chatKey(t.connId, t.chatId) : t.kind === 'ig' ? igKey(t.userId) : `igc:${t.commentId}`);

  async function sendTo(t: Target, text: string) {
    if (t.kind === 'tg') {
      await bot.api.sendMessage(t.chatId, text, { business_connection_id: t.connId });
    } else if (t.kind === 'igc') {
      if (!ig) throw new Error('Instagram не настроен');
      await replyToComment(ig, t.commentId, text, deps.fetch);
    } else {
      if (!ig) throw new Error('Instagram не настроен');
      await store.set(`ig:out:${t.userId}`, text, now() + 10 * 60_000); // чтобы эхо своего ответа не приняли за Алию
      await sendInstagram(ig, t.userId, text, deps.fetch);
    }
    await assistant!.onSent(keyOf(t), text);
  }

  const failHint = (t: Target) => t.kind === 'tg' ? 'Разрешите боту «Отвечать на сообщения» в Telegram Business.'
    : t.kind === 'igc' ? 'Instagram не принял ответ (комментарий удалён или скрыт).' : 'Instagram не принял ответ (прошло больше 24 ч или токен устарел).';

  /** Алия сама написала клиенту. Если перед этим она нажала «Отвечу сама», её ответ — правка черновика */
  async function ownReply(ck: string, text: string) {
    await assistant!.onOwnerMessage(ck, text);
    const sk = await store.get<{ q: string; draft: string }>(`as:skipped:${ck}`, now());
    if (sk && /[\p{L}\p{N}]/u.test(text)) {
      await store.del(`as:skipped:${ck}`);
      await learning.logEdit({ q: sk.q, draft: sk.draft, final: text.trim() });
    }
  }

  // ---------- Заготовки: тексты, которые Алия пишет клиентам снова и снова ----------
  // Взяты из её переписок. Кнопка в карточке отправляет текст клиенту сразу. Тексты меняются командой /templates.
  const TEMPLATES: { key: string; label: string; text: string }[] = [
    { key: 'cond', label: '📋 Условия', text: 'Заказ оформляется по 100% предоплате, стоимость за доставку рассчитываем и оплачиваем после получения трек-номера.\n\nДоставка СДЭКом в пункт выдачи около 15 дней по России, в зависимости от региона.' },
    { key: 'data', label: '📦 Данные', text: 'Напишите мне, пожалуйста, одним сообщением полностью ФИО и номер телефона, адрес пункта выдачи СДЭК 🙏🏼' },
    { key: 'customs', label: '🛃 Таможня', text: 'Когда заказ поступит на таможню, придёт СМС от СДЭК для заполнения ваших персональных данных, если их нет в базе.' },
    { key: 'pay', label: '💳 Реквизиты', text: '' }, // только то, что задала Алия (/templates) или PAYMENT_DETAILS
  ];
  async function templateText(key: string) {
    const own = await store.get<string>(`tpl:${key}`, now());
    if (own) return own;
    if (key === 'pay') return config.paymentDetails ?? '';
    return TEMPLATES.find(t => t.key === key)?.text ?? '';
  }
  async function templateRow(kb: InlineKeyboard, id: string) {
    for (const t of TEMPLATES) if (await templateText(t.key)) kb.text(t.label, `as:tpl:${t.key}:${id}`);
  }

  /** Чат с ботом, куда приходят черновики: личка Алии с ботом (узнаём из Telegram Business) */
  async function ownerChat(): Promise<number | null> {
    return (await store.get<number>('as:ownerchat', now())) ?? config.trustedIds[0] ?? null;
  }

  interface Incoming { target: Target; text: string; firstName?: string; whoHtml: string; canAutoSend: boolean; ownerChatId: number; context?: Turn[] }

  async function assist(m: Incoming) {
    if (!assistant) return;
    const ck = keyOf(m.target);
    const mode = await assistant.getMode();
    const res = await assistant.onClientMessage(ck, m.text, m.firstName, m.context);
    log('Помощник', { channel: m.target.kind, mode, result: res.kind, why: res.kind === 'skip' ? res.why : undefined });
    if (res.kind === 'skip') return;

    // Старый черновик для этого чата больше не актуален
    const old = await store.get<Draft & { id: string }>(`as:last:${ck}`, now());
    if (old?.cardId) await bot.api.deleteMessage(old.ownerChatId, old.cardId).catch(() => {});
    await store.del(`as:last:${ck}`);

    const quote = `<blockquote>${esc(m.text.slice(0, 500))}${m.text.length > 500 ? '…' : ''}</blockquote>`;

    if (mode === 'auto' && m.canAutoSend && await autoAllowed(ck)) {
      if (res.text) await sendTo(m.target, res.text).catch(err => log('Помощник: не отправил', (err as Error).message));
      if (res.kind === 'handoff') {
        await bot.api.sendMessage(m.ownerChatId,
          `🙋 Нужны вы: ${m.whoHtml} — ${esc(res.reason || 'вопрос не из базы')}${quote}\nПомощник в этом чате замолчал на ${config.assistantPauseHours} ч.`,
          { parse_mode: 'HTML', link_preview_options: { is_disabled: true } }).catch(() => {});
      }
      return;
    }
    // Вопрос для Алии (заказ, цена, посылка): без черновика, но с кнопками-заготовками, если она их не выключила
    if (res.kind === 'handoff' && await store.get('tpl:handoff:off', now())) return;

    const id = Math.random().toString(36).slice(2, 10);
    const draft: Draft = { target: m.target, text: res.kind === 'reply' ? res.text : '', ownerChatId: m.ownerChatId, q: m.text };
    // Клиент назвал цену в батах: считаем рубли по той же формуле, что и бот заказов. Клиенту уходит только по кнопке Алии
    const thb = findThb(m.text);
    if (thb && thb >= 50) draft.calc = priceRub(thb, pricing);
    // «Где посылка?»: заказ этого клиента из бота (Telegram id совпадает), трек уходит клиенту только по кнопке Алии
    const parcel = m.target.kind === 'tg' && PARCEL_Q.test(m.text) ? await lastOrderOf(m.target.chatId) : null;
    if (parcel) draft.orderId = parcel.id;
    const parcelLine = parcel ? `\n📦 Заказ №${parcel.id}: ${STATUS_TITLES[parcel.status]}${parcel.track ? `, трек <code>${esc(parcel.track)}</code>` : ''}.` : '';
    const calcLine = parcelLine + (draft.calc ? `\n💱 ${fmtThb(thb!)} ≈ <b>${rub(draft.calc)}</b> без доставки (курс ${pricing.thbRub}, комиссия ${pricing.commissionPct}%).` : '');
    try {
      const kb = new InlineKeyboard();
      if (res.kind === 'reply') kb.text('✅ Отправить', `as:send:${id}`).text('✏️ Править', `as:edit:${id}`).row();
      if (draft.calc) kb.text('💱 Отправить расчёт', `as:calc:${id}`).row();
      if (parcel?.track) kb.text('📦 Отправить трек', `as:trk:${id}`).row();
      const charts = await chartsFor(m.text);
      for (const c of charts) kb.text(`📏 ${c.label}`.slice(0, 40), `as:sz:${c.id}:${id}`);
      if (charts.length) kb.row();
      await templateRow(kb, id);
      kb.row().text(res.kind === 'reply' ? '✋ Отвечу сама' : '✋ Убрать', `as:skip:${id}`);
      const card = await bot.api.sendMessage(m.ownerChatId,
        res.kind === 'reply'
          ? `💬 ${m.whoHtml}:${quote}\nПредлагаю ответить:\n<blockquote>${esc(res.text)}</blockquote>${calcLine}`
          : `🙋 ${m.whoHtml}: ${esc(res.reason || 'вопрос для вас')}${quote}${calcLine}\nОтветьте сами или отправьте заготовку кнопкой.`,
        { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: kb });
      draft.cardId = card.message_id;
    } catch (err) {
      log('Помощник: не отправил черновик', (err as Error).message);
      return;
    }
    // Instagram разрешает ответить только в течение 24 ч после сообщения клиента
    const ttl = m.target.kind === 'ig' ? 23 * 3600_000 : DAY_MS;
    await store.set(`as:d:${id}`, draft, now() + ttl);
    await store.set(`as:last:${ck}`, { ...draft, id }, now() + ttl);
    // Ответ Алии на карточку (reply) тоже считается её вариантом ответа клиенту
    if (draft.cardId) await store.set(`as:card:${m.ownerChatId}:${draft.cardId}`, id, now() + ttl);
  }

  /**
   * Осторожность в режиме «сам отвечает»: не больше 3 автоответов одному клиенту и 20 всем за час.
   * Сверх этого — обычный черновик Алие. Так бот не выглядит для Instagram как массовая рассылка.
   */
  async function autoAllowed(ck: string) {
    const HOUR = 3600_000;
    if (await store.hit(`as:auto:${ck}`, now(), HOUR) > 3) return false;
    if (await store.hit('as:auto:all', now(), HOUR) > 20) return false;
    return true;
  }

  /** Учёт, как Алия обходится с черновиками. Когда почти всё уходит без правок, бот один раз предлагает автоответ */
  async function outcome(o: 'sent' | 'edited' | 'skipped', ownerChatId: number) {
    await learning.recordOutcome(o);
    if (o !== 'sent' || !assistant || await assistant.getMode() !== 'draft') return;
    const st = await learning.stats();
    if (st.total < 20 || st.share < 0.9 || await store.get('as:autooffer', now())) return;
    await store.set('as:autooffer', 1, now() + 30 * DAY_MS);
    await bot.api.sendMessage(ownerChatId,
      `🤖 Из последних ${st.total} черновиков вы отправили без правок ${st.sent}. Хотите, чтобы на такие частые вопросы помощник отвечал сам?\n\nЗаказы, цены конкретных вещей и всё необычное он по-прежнему оставит вам, а на комментарии будет только предлагать черновики. Вернуть черновики можно в любой момент командой /assistant.`,
      { reply_markup: new InlineKeyboard().text('🤖 Да, пусть отвечает сам', 'as:mode:auto').row().text('Пока нет', 'as:autono') }).catch(() => {});
  }
  bot.callbackQuery('as:autono', async ctx => {
    await ctx.answerCallbackQuery({ text: 'Хорошо, остаются черновики' });
    await ctx.editMessageReplyMarkup().catch(() => {});
  });

  /** Показать Алие черновик с кнопками. Возвращает false, если карточку отправить не удалось */
  async function draftCard(ownerChatId: number, target: Target, q: string, text: string, headHtml: string, ttl: number, sendLabel = '✅ Отправить') {
    const id = Math.random().toString(36).slice(2, 10);
    const draft: Draft = { target, text, ownerChatId, q };
    try {
      const card = await bot.api.sendMessage(ownerChatId,
        `${headHtml}<blockquote>${esc(q.slice(0, 500))}${q.length > 500 ? '…' : ''}</blockquote>\nПредлагаю ответить:\n<blockquote>${esc(text)}</blockquote>`,
        { parse_mode: 'HTML', link_preview_options: { is_disabled: true },
          reply_markup: new InlineKeyboard().text(sendLabel, `as:send:${id}`).text('✏️ Править', `as:edit:${id}`).row().text('✋ Отвечу сама', `as:skip:${id}`) });
      draft.cardId = card.message_id;
    } catch (err) {
      log('Помощник: не отправил черновик', (err as Error).message);
      return false;
    }
    const ck = keyOf(target);
    await store.set(`as:d:${id}`, draft, now() + ttl);
    await store.set(`as:last:${ck}`, { ...draft, id }, now() + ttl);
    // Ответ Алии на карточку (reply) тоже считается её вариантом ответа клиенту
    if (draft.cardId) await store.set(`as:card:${ownerChatId}:${draft.cardId}`, id, now() + ttl);
    return true;
  }

  /** Комментарии под постами: только черновики, публично помощник сам никогда не пишет */
  async function handleComments(comments: IgComment[]) {
    if (!assistant || !ig) return;
    const owner = await ownerChat();
    for (const c of comments) {
      if (c.fromId === ig.accountId) {
        // Алия ответила на комментарий сама: черновик к нему больше не нужен
        const old = c.parentId ? await store.get<Draft & { id: string }>(`as:last:igc:${c.parentId}`, now()) : null;
        if (old) {
          if (old.cardId) await bot.api.deleteMessage(old.ownerChatId, old.cardId).catch(() => {});
          await store.del(`as:last:igc:${c.parentId}`);
          await store.del(`as:d:${old.id}`);
        }
        continue;
      }
      if (await store.get(`igc:seen:${c.id}`, now())) continue;
      await store.set(`igc:seen:${c.id}`, 1, now() + 7 * DAY_MS);
      if (owner === null) { log('Instagram: не знаю чат Алии для черновиков'); continue; }
      const media = c.mediaId ? await fetchMedia(ig, c.mediaId, deps.fetch).catch(() => ({} as { caption?: string; permalink?: string })) : {};
      const res = await assistant.onComment(c.text, c.username, media.caption);
      log('Помощник: комментарий', { result: res.kind, why: res.kind === 'skip' ? res.why : undefined });
      if (res.kind !== 'reply') continue; // цены, заказы и всё непонятное Алия и так видит в Instagram
      const who = c.username ? `@${esc(c.username)}` : 'Кто-то';
      const where = media.permalink ? `<a href="${esc(media.permalink)}">под постом</a>` : 'под постом';
      await draftCard(owner, { kind: 'igc', commentId: c.id }, c.text, res.text, `💬 ${who} ${where} (комментарий, ответ увидят все):`, 3 * DAY_MS, '✅ Ответить в комментариях');
    }
  }

  async function assistTelegram(connId: string, biz: Biz, msg: Message) {
    if (!assistant || msg.chat.type !== 'private') return;
    const from = msg.from!;
    const name = esc([from.first_name, from.last_name].filter(Boolean).join(' ') || 'клиент');
    await trends.noteMessage(msg.text ?? msg.caption ?? '').catch(err => log('Тренды: счётчик', (err as Error).message));
    await assist({
      target: { kind: 'tg', connId, chatId: msg.chat.id }, text: msg.text ?? msg.caption ?? '', firstName: from.first_name,
      whoHtml: `<a href="tg://user?id=${from.id}">${name}</a> (Telegram)`, canAutoSend: !!biz.canReply, ownerChatId: biz.ownerChatId,
    });
  }

  /** Сообщения директа Instagram из вебхука */
  async function handleInstagram(messages: IgMessage[]) {
    if (!assistant || !ig) return;
    const owner = await ownerChat();
    for (const m of messages) {
      if (m.isEcho) {
        // Сообщение со стороны Алии: её собственное (помощник замолкает) или эхо ответа помощника
        const ours = await store.get<string>(`ig:out:${m.recipientId}`, now());
        if (ours !== null && ours.trim() === m.text.trim()) { await store.del(`ig:out:${m.recipientId}`); continue; }
        await ownReply(igKey(m.recipientId), m.text);
        continue;
      }
      if (m.senderId === ig.accountId) continue;
      // Ответ (и эмодзи-реакция) на сторис и отметка в сторис: помощник предлагает короткий ответ, только черновиком
      const storyTag = m.story === 'reply' ? '[Ответ на вашу сторис]' : m.story === 'mention' ? '[Отметил(а) вас в своей сторис]' : '';
      const text = storyTag ? `${storyTag} ${m.text}`.trim() : m.text;
      if (!text.trim()) continue; // вложения без текста оставляем Алие
      if (await store.get(`ig:mid:${m.mid}`, now())) continue; // Meta может прислать одно событие дважды
      await store.set(`ig:mid:${m.mid}`, 1, now() + DAY_MS);
      if (!m.story) await trends.noteMessage(m.text).catch(err => log('Тренды: счётчик', (err as Error).message));
      if (owner === null) { log('Instagram: не знаю чат Алии для черновиков (подключите бота в Telegram Business)'); continue; }
      // Переписка из Instagram, включая сообщения Алии до включения помощника, и имя клиента
      let context: Turn[] | undefined;
      try {
        const h = await fetchHistory(ig, m.senderId, 12, deps.fetch);
        if (h.length) context = h.map(t => ({ role: t.fromAliia ? 'aliia' as const : 'client' as const, text: t.text }));
        const last = context?.at(-1);
        if (storyTag && last?.role === 'client' && last.text.trim() === m.text.trim()) last.text = text;
      } catch (err) { log('Instagram: не получил историю', (err as Error).message); }
      const p = await fetchProfile(ig, m.senderId, deps.fetch).catch(() => ({} as { name?: string; username?: string }));
      const who = p.username ? `@${esc(p.username)}${p.name ? ` (${esc(p.name)})` : ''}` : 'клиент';
      await assist({
        target: { kind: 'ig', userId: m.senderId }, text, firstName: p.name?.split(' ')[0], context,
        whoHtml: `${who} в Instagram (<a href="https://www.instagram.com/direct/inbox/">${m.story === 'reply' ? 'ответ на сторис' : m.story === 'mention' ? 'отметка в сторис' : 'директ'}</a>)`,
        canAutoSend: !m.story, ownerChatId: owner,
      });
    }
  }

  bot.callbackQuery(/^as:(send|skip):(\w+)$/, async ctx => {
    const id = ctx.match[2];
    const d = await store.get<Draft>(`as:d:${id}`, now());
    if (!d) {
      await ctx.answerCallbackQuery({ text: 'Черновик устарел' });
      return ctx.editMessageReplyMarkup().catch(() => {});
    }
    await store.del(`as:d:${id}`);
    await store.del(`as:last:${keyOf(d.target)}`);
    if (await store.get<string>(`as:editing:${d.ownerChatId}`, now()) === id) await store.del(`as:editing:${d.ownerChatId}`);
    if (ctx.match[1] === 'skip') {
      // Её собственный ответ в этом чате тоже научит помощника (см. ownReply)
      await store.set(`as:skipped:${keyOf(d.target)}`, { q: d.q ?? '', draft: d.text }, now() + 3 * 3600_000);
      await outcome('skipped', d.ownerChatId);
      await ctx.answerCallbackQuery({ text: 'Хорошо, отвечаете сами' });
      return ctx.deleteMessage().catch(() => {});
    }
    try {
      await sendTo(d.target, d.text);
      await ctx.answerCallbackQuery({ text: 'Отправлено ✅' });
      await outcome('sent', d.ownerChatId);
      await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard().text('✅ Отправлено', 'as:noop') }).catch(() => {});
    } catch (err) {
      log('Помощник: не отправил', (err as Error).message);
      const hint = failHint(d.target);
      await ctx.answerCallbackQuery({ text: `Не получилось отправить. ${hint}`, show_alert: true });
    }
  });
  bot.callbackQuery('as:noop', ctx => ctx.answerCallbackQuery());

  // ---------- Таблицы размеров: Алия один раз присылает фото, помощник предлагает нужную к вопросу о размере ----------
  interface Chart { id: string; label: string; fileId: string }
  const charts = async () => (await store.get<Chart[]>('sz:list', now())) ?? [];
  const SIZE_Q = /размер|рост|замер|параметр|сетк|какой брать|маломер|большемер|\b(xs|s|m|l|xl|xxl)\b/i;
  const words = (s: string) => s.toLowerCase().match(/[a-zа-яё]{4,}/g)?.map(w => w.slice(0, 5)) ?? [];
  /** До трёх таблиц к вопросу о размере: сначала те, чьё название похоже на вопрос */
  async function chartsFor(q: string) {
    if (!SIZE_Q.test(q)) return [];
    const qw = new Set(words(q));
    return (await charts()).map(c => ({ c, score: words(c.label).filter(w => qw.has(w)).length }))
      .sort((a, b) => b.score - a.score).slice(0, 3).map(x => x.c);
  }
  async function sendChart(t: Target, c: Chart) {
    if (t.kind === 'tg') return void await bot.api.sendPhoto(t.chatId, c.fileId, { business_connection_id: t.connId });
    if (t.kind !== 'ig' || !ig) throw new Error('Не поддерживается');
    // Instagram берёт картинку по ссылке: отдаём её через воркер по случайному адресу
    const origin = await store.get<string>('crm:origin', now());
    if (!origin) throw new Error('Не знаю адрес воркера');
    let token = await store.get<string>(`sz:tok:${c.id}`, now());
    if (!token) { token = crypto.randomUUID().replace(/-/g, ''); await store.set(`sz:tok:${c.id}`, token, now() + 365 * DAY_MS); await store.set(`media:${token}`, c.fileId, now() + 365 * DAY_MS); }
    await sendImage(ig, t.userId, `${origin}/m/${token}.jpg`, deps.fetch);
  }

  bot.callbackQuery(/^as:sz:(\w+):(\w+)$/, async ctx => {
    const c = (await charts()).find(x => x.id === ctx.match[1]);
    const d = await store.get<Draft>(`as:d:${ctx.match[2]}`, now());
    if (!c || !d) return ctx.answerCallbackQuery({ text: 'Карточка устарела, ответьте в самом мессенджере' });
    try {
      await sendChart(d.target, c);
      await ctx.answerCallbackQuery({ text: `Отправлено: ${c.label}` });
    } catch (err) {
      log('Помощник: не отправил таблицу', (err as Error).message);
      await ctx.answerCallbackQuery({ text: 'Не получилось отправить. Отправьте таблицу в самом мессенджере.', show_alert: true });
    }
  });

  async function sizesCard() {
    const list = await charts();
    const kb = new InlineKeyboard();
    list.forEach((c, i) => { kb.text(`🗑 ${i + 1}`, `as:szdel:${c.id}`); if (i % 5 === 4) kb.row(); });
    kb.row().text('➕ Добавить таблицу', 'as:szadd');
    return { text: `📏 Таблицы размеров. На вопрос о размере помощник добавит в карточку кнопку с подходящей таблицей, а вы отправите её клиенту одним нажатием.\n\n${list.length ? list.map((c, i) => `${i + 1}. ${c.label}`).join('\n') : 'Пока таблиц нет.'}`, kb };
  }
  bot.chatType('private').command('sizes', async ctx => {
    if (!await canManage(ctx.from.id)) return;
    const c = await sizesCard();
    return ctx.reply(c.text, { reply_markup: c.kb });
  });
  bot.callbackQuery('as:szadd', async ctx => {
    if (!await canManage(ctx.from.id)) return ctx.answerCallbackQuery();
    await store.set(`sz:adding:${ctx.from.id}`, 1, now() + 3600_000);
    await ctx.answerCallbackQuery();
    await ctx.reply('Пришлите фото или скриншот таблицы, в подписи напишите, что это, например: «Uniqlo брюки на флисе, женские». Можно несколько подряд, каждое со своей подписью.');
  });
  bot.callbackQuery(/^as:szdel:(\w+)$/, async ctx => {
    if (!await canManage(ctx.from.id)) return ctx.answerCallbackQuery();
    await store.set('sz:list', (await charts()).filter(c => c.id !== ctx.match[1]), now() + 10 * 365 * DAY_MS);
    const c = await sizesCard();
    await ctx.editMessageText(c.text, { reply_markup: c.kb }).catch(() => {});
    return ctx.answerCallbackQuery({ text: 'Убрано' });
  });
  // Фото таблицы от Алии. Должно стоять раньше приёма заказов: иначе фото ушло бы в корзину
  bot.chatType('private').on('message:photo', async (ctx, next) => {
    if (!await store.get(`sz:adding:${ctx.from.id}`, now()) || !await canManage(ctx.from.id)) return next();
    await store.set(`sz:adding:${ctx.from.id}`, 1, now() + 3600_000);
    const list = await charts();
    if (list.length >= 15) return ctx.reply('Таблиц уже 15, уберите лишние в /sizes.');
    const label = (ctx.msg.caption ?? '').trim().slice(0, 60) || `Таблица ${list.length + 1}`;
    list.push({ id: Math.random().toString(36).slice(2, 8), label, fileId: ctx.msg.photo.at(-1)!.file_id });
    await store.set('sz:list', list, now() + 10 * 365 * DAY_MS);
    return ctx.reply(`Сохранила таблицу «${label}» ✅ Ещё одну? Просто пришлите следующее фото. Список: /sizes`);
  });

  // ---------- «Где посылка?»: трек из заказа в CRM ----------
  const PARCEL_Q = /трек|посылк|где (мой |наш )?заказ|когда (придет|придёт|приедет|отправ)|отправили|отслед/i;
  async function lastOrderOf(userId: number): Promise<Order | null> {
    const seq = (await store.get<number>('ord:seq', now())) ?? 0;
    const keys = Array.from({ length: Math.min(seq, 3000) }, (_, i) => `ord:${seq - i}`);
    const map = await store.getMany<Order>(keys, now());
    return [...map.values()].filter(o => o.userId === userId && o.status !== 'cancelled').sort((a, b) => b.id - a.id)[0] ?? null;
  }
  const trackText = (o: Order) => `Ваш заказ отправлен 📦\nТрек-номер: ${o.track}${/^\d{8,14}$/.test(o.track ?? '') ? `\nОтследить: https://www.cdek.ru/ru/tracking?order_id=${o.track}` : ''}`;
  bot.callbackQuery(/^as:trk:(\w+)$/, async ctx => {
    const d = await store.get<Draft>(`as:d:${ctx.match[1]}`, now());
    const o = d?.orderId ? await store.get<Order>(`ord:${d.orderId}`, now()) : null;
    if (!d || !o?.track) return ctx.answerCallbackQuery({ text: 'Карточка устарела, ответьте в самом мессенджере' });
    try {
      await sendTo(d.target, trackText(o));
      await ctx.answerCallbackQuery({ text: 'Трек отправлен' });
    } catch (err) {
      log('Помощник: не отправил трек', (err as Error).message);
      await ctx.answerCallbackQuery({ text: 'Не получилось отправить. Ответьте в самом мессенджере.', show_alert: true });
    }
  });

  /** Цена как пишет Алия: 5.810₽ */
  const rub = (n: number) => `${n.toLocaleString('ru-RU').replace(/\s/g, '.')}₽`;
  const calcText = (n: number) => `По этой цене выйдет примерно ${rub(n)} без доставки. Точную сумму подтвержу, когда проверю наличие 🙂`;

  bot.callbackQuery(/^as:calc:(\w+)$/, async ctx => {
    const d = await store.get<Draft>(`as:d:${ctx.match[1]}`, now());
    if (!d?.calc) return ctx.answerCallbackQuery({ text: 'Карточка устарела, ответьте в самом мессенджере' });
    try {
      await sendTo(d.target, calcText(d.calc));
      await ctx.answerCallbackQuery({ text: `Отправлено: ≈ ${rub(d.calc)}` });
    } catch (err) {
      log('Помощник: не отправил расчёт', (err as Error).message);
      await ctx.answerCallbackQuery({ text: 'Не получилось отправить. Ответьте в самом мессенджере.', show_alert: true });
    }
  });

  // Калькулятор для Алии: «/calc 1490» → сколько это в рублях для клиента
  bot.chatType('private').command('calc', async ctx => {
    if (!await canManage(ctx.from.id)) return;
    const n = findThb(ctx.match + ' бат');
    if (!n) return ctx.reply('Напишите цену в батах, например: /calc 1490');
    return ctx.reply(`${fmtThb(n)} ≈ ${rub(priceRub(n, pricing))} без доставки (курс ${pricing.thbRub}, комиссия ${pricing.commissionPct}%, минимум ${pricing.commissionMinRub}₽).`);
  });

  bot.callbackQuery(/^as:tpl:(\w+):(\w+)$/, async ctx => {
    const [, key, id] = ctx.match;
    const d = await store.get<Draft>(`as:d:${id}`, now());
    const text = await templateText(key);
    if (!d || !text) return ctx.answerCallbackQuery({ text: 'Карточка устарела, ответьте в самом мессенджере' });
    try {
      await sendTo(d.target, text);
      await ctx.answerCallbackQuery({ text: `Отправлено: ${TEMPLATES.find(t => t.key === key)?.label ?? ''}` });
    } catch (err) {
      log('Помощник: не отправил заготовку', (err as Error).message);
      await ctx.answerCallbackQuery({ text: d.target.kind === 'tg' ? 'Не получилось отправить. Разрешите боту «Отвечать на сообщения» в Telegram Business.' : 'Не получилось отправить: Instagram не принял ответ (прошло больше 24 ч или токен устарел).', show_alert: true });
    }
  });

  async function templatesCard() {
    const kb = new InlineKeyboard();
    const lines: string[] = [];
    for (const t of TEMPLATES) {
      const text = await templateText(t.key);
      lines.push(`<b>${t.label}</b>\n${text ? esc(text) : '<i>не задано: кнопка не показывается</i>'}`);
      kb.text(`✏️ ${t.label}`, `as:tple:${t.key}`).row();
    }
    const off = !!(await store.get('tpl:handoff:off', now()));
    kb.text(off ? '🔕 К вопросам «для вас»: выключены' : '🔔 К вопросам «для вас»: включены', 'as:tplh');
    return { text: `Заготовки: кнопка в карточке сразу отправляет текст клиенту.\n\n${lines.join('\n\n')}\n\nЧтобы изменить, нажмите ✏️ и пришлите новый текст. «-» вернёт текст по умолчанию.`, kb };
  }
  bot.chatType('private').command('templates', async ctx => {
    if (!await canManage(ctx.from.id)) return;
    const c = await templatesCard();
    return ctx.reply(c.text, { parse_mode: 'HTML', reply_markup: c.kb });
  });
  bot.callbackQuery(/^as:tple:(\w+)$/, async ctx => {
    if (!await canManage(ctx.from.id) || !TEMPLATES.some(t => t.key === ctx.match[1])) return ctx.answerCallbackQuery();
    await store.set(`tpl:editing:${ctx.from.id}`, ctx.match[1], now() + 3600_000);
    await ctx.answerCallbackQuery();
    await ctx.reply(`Пришлите новый текст для «${TEMPLATES.find(t => t.key === ctx.match[1])!.label}» следующим сообщением.`, { reply_markup: { force_reply: true } });
  });
  bot.callbackQuery('as:tplh', async ctx => {
    if (!await canManage(ctx.from.id)) return ctx.answerCallbackQuery();
    if (await store.get('tpl:handoff:off', now())) await store.del('tpl:handoff:off');
    else await store.set('tpl:handoff:off', 1, now() + 10 * 365 * DAY_MS);
    const c = await templatesCard();
    await ctx.editMessageText(c.text, { parse_mode: 'HTML', reply_markup: c.kb }).catch(() => {});
    return ctx.answerCallbackQuery({ text: 'Готово' });
  });

  // «✏️ Править»: Алия пишет свой вариант следующим сообщением (или ответом на карточку), бот отправляет его клиенту
  const EDIT_TTL = 2 * 3600_000;
  bot.callbackQuery(/^as:edit:(\w+)$/, async ctx => {
    const id = ctx.match[1];
    const d = await store.get<Draft>(`as:d:${id}`, now());
    if (!d) {
      await ctx.answerCallbackQuery({ text: 'Черновик устарел' });
      return ctx.editMessageReplyMarkup().catch(() => {});
    }
    await store.set(`as:editing:${d.ownerChatId}`, id, now() + EDIT_TTL);
    await ctx.answerCallbackQuery({ text: 'Напишите свой вариант' });
    const prompt = await bot.api.sendMessage(d.ownerChatId,
      `✏️ Напишите свой вариант следующим сообщением, я отправлю его клиенту.\n\nЧерновик (нажмите на текст, чтобы скопировать и поправить):\n<code>${esc(d.text)}</code>`,
      { parse_mode: 'HTML', reply_markup: { force_reply: true, input_field_placeholder: 'Ваш ответ клиенту' } }).catch(() => null);
    if (prompt) await store.set(`as:card:${d.ownerChatId}:${prompt.message_id}`, id, now() + EDIT_TTL);
  });

  bot.chatType('private').on('message:text', async (ctx, next) => {
    if (!assistant || ctx.msg.text.startsWith('/')) return next();
    const tplKey = await store.get<string>(`tpl:editing:${ctx.from.id}`, now());
    if (tplKey) {
      await store.del(`tpl:editing:${ctx.from.id}`);
      const text = ctx.msg.text.trim();
      if (text === '-') await store.del(`tpl:${tplKey}`);
      else await store.set(`tpl:${tplKey}`, text.slice(0, 2000), now() + 10 * 365 * DAY_MS);
      return ctx.reply(text === '-' ? 'Вернула текст по умолчанию ✅' : 'Заготовка сохранена ✅');
    }
    const chatId = ctx.chat.id;
    const replyTo = ctx.msg.reply_to_message?.message_id;
    const id = (replyTo && await store.get<string>(`as:card:${chatId}:${replyTo}`, now())) || await store.get<string>(`as:editing:${chatId}`, now());
    if (!id) return next();
    const d = await store.get<Draft>(`as:d:${id}`, now());
    await store.del(`as:editing:${chatId}`);
    if (!d || d.ownerChatId !== chatId) return ctx.reply('Этот черновик уже устарел или отправлен. Ответьте клиенту в самом мессенджере.');
    const text = ctx.msg.text.trim();
    try {
      await sendTo(d.target, text);
    } catch (err) {
      log('Помощник: не отправил вариант Алии', (err as Error).message);
      const hint = failHint(d.target);
      return ctx.reply(`Не получилось отправить. ${hint}`);
    }
    await learning.logEdit({ q: d.q ?? '', draft: d.text, final: text });
    await outcome('edited', chatId);
    await store.del(`as:d:${id}`);
    await store.del(`as:last:${keyOf(d.target)}`);
    if (d.cardId) await bot.api.editMessageReplyMarkup(chatId, d.cardId, { reply_markup: new InlineKeyboard().text('✅ Отправлен ваш вариант', 'as:noop') }).catch(() => {});
    await ctx.reply('Отправлено ✅', { reply_parameters: { message_id: ctx.msg.message_id } });
  });

  const canManage = async (userId: number) => config.trustedIds.includes(userId) || !!(await store.get(`owner:${userId}`, now()));

  async function modeCard(mode: Mode) {
    const st = await learning.stats();
    const stat = st.total ? `\n\nИз последних ${st.total} черновиков без правок отправлено ${st.sent} (${Math.round(st.share * 100)}%).` : '';
    const kb = new InlineKeyboard();
    for (const m of MODES) kb.text((m === mode ? '• ' : '') + MODE_TITLES[m].split(':')[0], `as:mode:${m}`).row();
    return { text: `ИИ-помощник в личке: ${MODE_TITLES[mode]}\n\nОн отвечает только на частые вопросы по вашей базе ответов. Заказы, цены конкретных вещей, торг и всё необычное оставляет вам. Если вы сами написали клиенту, помощник молчит в этом чате ${config.assistantPauseHours} ч. На комментарии он всегда только предлагает черновики.${stat}`, kb };
  }

  bot.chatType('private').command('assistant', async ctx => {
    if (!await canManage(ctx.from.id)) return;
    if (!assistant) return ctx.reply('Помощник не настроен: нужен секрет ANTHROPIC_API_KEY в настройках воркера.');
    const c = await modeCard(await assistant.getMode());
    return ctx.reply(c.text, { reply_markup: c.kb });
  });

  bot.callbackQuery(/^as:mode:(off|draft|auto)$/, async ctx => {
    if (!assistant || !await canManage(ctx.from.id)) return ctx.answerCallbackQuery();
    const mode = ctx.match[1] as Mode;
    await assistant.setMode(mode);
    const c = await modeCard(mode);
    if (/Хотите, чтобы на такие/.test(ctx.callbackQuery.message?.text ?? '')) await ctx.editMessageText(`${MODE_TITLES[mode]}. Вернуть черновики: /assistant`).catch(() => {});
    else await ctx.editMessageText(c.text, { reply_markup: c.kb }).catch(() => {});
    return ctx.answerCallbackQuery({ text: 'Готово' });
  });

  // ---------- Обучение на правках: раз в неделю предложения в базу ответов ----------

  const WEEK_MS = 7 * DAY_MS;
  interface Proposal { items: string[]; added: number[] }

  function proposalKb(pid: string, p: Proposal) {
    const kb = new InlineKeyboard();
    const left = p.items.map((_, i) => i).filter(i => !p.added.includes(i));
    left.forEach((i, n) => { kb.text(`➕ ${i + 1}`, `as:les:add:${pid}:${i}`); if (n % 5 === 4) kb.row(); });
    if (left.length) kb.row().text('✅ Добавить все', `as:les:add:${pid}:all`).text('🙅 Не надо', `as:les:no:${pid}`);
    else kb.text('✅ Добавлено в базу', 'as:noop');
    return kb;
  }

  /**
   * Собрать правки и предложить Алие дополнения к базе. Сам запускается раз в неделю днём по Бангкоку,
   * force — по кнопке в /lessons. Возвращает, что получилось, для ответа на кнопку.
   */
  async function proposeLessons(force = false): Promise<string> {
    if (!assistant || !suggest) return 'Помощник не настроен';
    if (!force) {
      const last = await store.get<number>('as:lessons:at', now());
      if (last === null) { await store.set('as:lessons:at', now(), now() + 10 * 365 * DAY_MS); return 'начало недели'; }
      const bkkHour = new Date(now() + 7 * 3600_000).getUTCHours();
      if (now() - last < WEEK_MS || bkkHour < 11 || bkkHour >= 20) return 'ещё рано';
    }
    const owner = await ownerChat();
    if (owner === null) return 'Не знаю ваш чат с ботом';
    await store.set('as:lessons:at', now(), now() + 10 * 365 * DAY_MS); // до запроса к Claude, чтобы cron не повторил
    const edits = await learning.edits();
    if (!edits.length) return 'Правок пока нет';
    let items: string[];
    try {
      items = await suggest(edits, await learning.lessons());
    } catch (err) {
      log('Обучение: ошибка Claude', (err as Error).message);
      return 'Не получилось, попробуйте позже';
    }
    await learning.clearEdits();
    if (!items.length) return 'Из правок нечего добавить в базу';
    await sendProposal(owner, items, `📚 Вы поправили помощника ${edits.length} раз(а).`);
    return `Предложений: ${items.length}`;
  }

  /** Показать Алие предложения для базы с кнопками */
  async function sendProposal(owner: number, items: string[], intro: string) {
    const pid = Math.random().toString(36).slice(2, 10);
    const p: Proposal = { items, added: [] };
    await store.set(`as:prop:${pid}`, p, now() + WEEK_MS);
    await bot.api.sendMessage(owner,
      `${intro} Вот что предлагаю запомнить в базе ответов:\n\n${items.map((t, i) => `${i + 1}. ${esc(t)}`).join('\n')}\n\nНажмите номер, чтобы добавить пункт, или «Добавить все». Без вашего «да» ничего не добавится.`,
      { parse_mode: 'HTML', reply_markup: proposalKb(pid, p) }).catch(err => log('Обучение: не отправил', (err as Error).message));
  }

  /**
   * Один раз после запуска: изучить переписки директа Instagram с момента включения помощника
   * (ASSISTANT_SINCE, по умолчанию 11.12.2026). Её ответы сразу становятся образцами, а общие
   * выводы приходят Алие на одобрение. Черновики того времени не сохранялись, поэтому учимся на её ответах.
   */
  async function learnFromHistory(force = false): Promise<string> {
    if (!assistant || !suggest || !ig) return 'Instagram или помощник не настроены';
    if (!force) {
      if (await store.get('as:histlearned', now())) return 'уже';
      const bkkHour = new Date(now() + 7 * 3600_000).getUTCHours();
      if (bkkHour < 11 || bkkHour >= 20) return 'ещё рано';
    }
    const owner = await ownerChat();
    if (owner === null) return 'Не знаю ваш чат с ботом';
    await store.set('as:histlearned', 1, now() + 10 * 365 * DAY_MS);
    let pairs: { q: string; a: string; at: number }[];
    try {
      pairs = await fetchRecentPairs(ig, config.assistantSince, { f: deps.fetch });
    } catch (err) {
      log('Обучение: не получил переписки', (err as Error).message);
      await store.set('as:histlearned', 1, now() + 6 * 3600_000); // попробуем ещё раз через 6 ч, не чаще
      return 'Instagram не отдал переписки, попробуйте позже';
    }
    if (!pairs.length) return 'В директе с момента запуска нет ваших ответов';
    await learning.addExamples(pairs.slice(-20).map(({ q, a }) => ({ q, a })));
    let items: string[] = [];
    try {
      items = await suggest(pairs.slice(-60).map(p => ({ q: p.q, draft: '', final: p.a, at: p.at })), await learning.lessons());
    } catch (err) { log('Обучение: ошибка Claude', (err as Error).message); }
    if (items.length) await sendProposal(owner, items, `📚 Я изучил ваши ответы в директе Instagram с момента запуска помощника (${pairs.length}). Теперь на похожие вопросы он отвечает так, как отвечали вы.`);
    return `Изучено ответов: ${pairs.length}, предложений: ${items.length}`;
  }

  bot.callbackQuery(/^as:les:add:(\w+):(\d+|all)$/, async ctx => {
    const pid = ctx.match[1];
    const p = await store.get<Proposal>(`as:prop:${pid}`, now());
    if (!p) { await ctx.answerCallbackQuery({ text: 'Предложение устарело' }); return ctx.editMessageReplyMarkup().catch(() => {}); }
    const pick = ctx.match[2] === 'all' ? p.items.map((_, i) => i).filter(i => !p.added.includes(i)) : [Number(ctx.match[2])].filter(i => i < p.items.length && !p.added.includes(i));
    await learning.addLessons(pick.map(i => p.items[i]));
    p.added.push(...pick);
    await store.set(`as:prop:${pid}`, p, now() + WEEK_MS);
    await ctx.answerCallbackQuery({ text: 'Добавлено в базу ✅' });
    await ctx.editMessageReplyMarkup({ reply_markup: proposalKb(pid, p) }).catch(() => {});
  });
  bot.callbackQuery(/^as:les:no:(\w+)$/, async ctx => {
    await store.del(`as:prop:${ctx.match[1]}`);
    await ctx.answerCallbackQuery({ text: 'Хорошо, не добавляю' });
    await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard().text('🙅 Не добавлено', 'as:noop') }).catch(() => {});
  });

  async function lessonsCard() {
    const list = await learning.lessons();
    const edits = (await learning.edits()).length;
    const kb = new InlineKeyboard();
    list.forEach((_, i) => { kb.text(`🗑 ${i + 1}`, `as:les:del:${i}`); if (i % 5 === 4) kb.row(); });
    if (edits) kb.row().text('📚 Предложить сейчас', 'as:les:now');
    if (ig) kb.row().text('📥 Изучить директ с запуска', 'as:les:hist');
    const text = (list.length
      ? `📚 Что помощник выучил по вашим правкам:\n\n${list.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n\n🗑 с номером убирает пункт.`
      : '📚 Помощник пока ничего не выучил по вашим правкам.')
      + `\n\nНовых правок: ${edits}. Раз в неделю я предлагаю, что из них запомнить.`;
    return { text, kb };
  }

  bot.chatType('private').command('lessons', async ctx => {
    if (!await canManage(ctx.from.id)) return;
    if (!assistant) return ctx.reply('Помощник не настроен: нужен секрет ANTHROPIC_API_KEY в настройках воркера.');
    const c = await lessonsCard();
    return ctx.reply(c.text, { reply_markup: c.kb });
  });
  bot.callbackQuery(/^as:les:del:(\d+)$/, async ctx => {
    if (!await canManage(ctx.from.id)) return ctx.answerCallbackQuery();
    await learning.removeLesson(Number(ctx.match[1]));
    const c = await lessonsCard();
    await ctx.editMessageText(c.text, { reply_markup: c.kb }).catch(() => {});
    return ctx.answerCallbackQuery({ text: 'Убрано' });
  });
  bot.callbackQuery('as:les:hist', async ctx => {
    if (!await canManage(ctx.from.id)) return ctx.answerCallbackQuery();
    await ctx.answerCallbackQuery({ text: 'Изучаю переписки…' });
    await ctx.reply(await learnFromHistory(true));
  });
  bot.callbackQuery('as:les:now', async ctx => {
    if (!await canManage(ctx.from.id)) return ctx.answerCallbackQuery();
    await ctx.answerCallbackQuery({ text: 'Смотрю правки…' });
    const res = await proposeLessons(true);
    if (!res.startsWith('Предложений')) await ctx.reply(res);
  });

  // ---------- Новые участники: капча, чужие боты ----------

  async function onJoin(chatId: number, user: User, adderId: number | undefined) {
    if (user.id === bot.botInfo.id) return;
    const k = key(chatId, user.id);
    if (await store.get(`join:${k}`, now())) return; // одно вступление приходит двумя событиями
    await store.set(`join:${k}`, 1, now() + 60_000);

    if (user.is_bot) {
      if (adderId && adderId !== user.id && await isAdmin(chatId, adderId)) return;
      await bot.api.banChatMember(chatId, user.id).catch(() => {});
      log('Удалён чужой бот', user.username, 'добавил', adderId);
      await notice(chatId, `🤖 Бот @${esc(user.username ?? '?')} удалён: ботов в группу добавляют только админы.`);
      return;
    }
    if (await isAdmin(chatId, user.id)) return;

    await mute(chatId, user.id, 24 * 60); // до прохождения капчи писать нельзя
    const options = [...CAPTCHA_EMOJI].sort(() => Math.random() - 0.5).slice(0, 4);
    const answer = options[Math.floor(Math.random() * options.length)];
    const kb = new InlineKeyboard();
    options.forEach(e => kb.text(e, `cap:${user.id}:${e}`));
    const p: Pending = { answer };
    await store.set(`pending:${k}`, p, now() + DAY_MS);
    await store.addJob(now() + config.captchaTimeoutSec * 1000, 'captcha', { chatId, userId: user.id });
    try {
      const m = await bot.api.sendMessage(chatId,
        `Здравствуйте, ${who(user)}! 👋 Это группа Алии.\nЧтобы писать, нажмите на ${answer} в течение ${Math.round(config.captchaTimeoutSec / 60) || 1} мин. Так мы защищаемся от спам-ботов.`,
        { parse_mode: 'HTML', reply_markup: kb });
      p.messageId = m.message_id;
      await store.set(`pending:${k}`, p, now() + DAY_MS);
    } catch (err) {
      log('Не удалось отправить капчу', (err as Error).message);
    }
  }

  async function captchaTimeout(chatId: number, userId: number) {
    const p = await store.get<Pending>(`pending:${key(chatId, userId)}`, now());
    if (!p) return; // уже прошёл капчу
    await store.del(`pending:${key(chatId, userId)}`);
    if (p.messageId) await del(chatId, p.messageId);
    await kick(chatId, userId);
    log('Капча не пройдена (время вышло)', chatId, userId);
  }

  bot.on('chat_member', async ctx => {
    const { old_chat_member: o, new_chat_member: n, chat, from } = ctx.chatMember;
    if (!guarded(chat.id)) return;
    const wasIn = ['member', 'administrator', 'creator'].includes(o.status) || (o.status === 'restricted' && o.is_member);
    const isIn = ['member', 'administrator', 'creator'].includes(n.status) || (n.status === 'restricted' && n.is_member);
    if (!wasIn && isIn) await onJoin(chat.id, n.user, from.id);
  });

  bot.on('message:new_chat_members', async ctx => {
    if (!guarded(ctx.chat.id)) return;
    await del(ctx.chat.id, ctx.msg.message_id);
    for (const u of ctx.msg.new_chat_members) await onJoin(ctx.chat.id, u, ctx.from?.id);
  });
  bot.on('message:left_chat_member', ctx => (guarded(ctx.chat.id) ? del(ctx.chat.id, ctx.msg.message_id) : undefined));

  bot.callbackQuery(/^cap:(\d+):(.+)$/, async ctx => {
    const chatId = ctx.chat?.id;
    const userId = Number(ctx.match[1]);
    if (!chatId) return ctx.answerCallbackQuery();
    if (ctx.from.id !== userId) return ctx.answerCallbackQuery({ text: 'Эта кнопка для нового участника 🙂' });
    const p = await store.get<Pending>(`pending:${key(chatId, userId)}`, now());
    if (!p) return ctx.answerCallbackQuery();
    await store.del(`pending:${key(chatId, userId)}`);
    if (p.messageId) await del(chatId, p.messageId);
    if (ctx.match[2] === p.answer) {
      await unmute(chatId, userId);
      await ctx.answerCallbackQuery({ text: 'Спасибо! Добро пожаловать 💛' });
    } else {
      await ctx.answerCallbackQuery({ text: 'Неверно. Можно зайти снова и попробовать ещё раз.' });
      await kick(chatId, userId);
      log('Капча не пройдена (неверный ответ)', chatId, userId);
    }
  });

  // ---------- Сам бот: добавили в группу ----------

  bot.on('my_chat_member', async ctx => {
    const { chat, new_chat_member: n } = ctx.myChatMember;
    if (chat.type === 'private' || chat.type === 'channel') return; // в каналах бот ничего не пишет
    if (!guarded(chat.id)) {
      if (n.status !== 'left' && n.status !== 'kicked') {
        log('Меня добавили в чужую группу, выхожу:', chat.id, 'title' in chat ? chat.title : '');
        await bot.api.leaveChat(chat.id).catch(() => {});
      }
      return;
    }
    if (n.status === 'member' || n.status === 'restricted') {
      log('Добавлен в группу', chat.id, '— сделайте меня админом');
      await bot.api.sendMessage(chat.id, 'Чтобы охранять группу, мне нужны права админа: «Удаление сообщений» и «Блокировка участников».').catch(() => {});
    } else if (n.status === 'administrator') {
      const missing = [!n.can_delete_messages && '«Удаление сообщений»', !n.can_restrict_members && '«Блокировка участников»'].filter(Boolean);
      log('Стал админом в группе', chat.id, missing.length ? `не хватает прав: ${missing.join(', ')}` : 'все права есть');
      if (missing.length) await bot.api.sendMessage(chat.id, `Не хватает прав: ${missing.join(', ')}.`).catch(() => {});
    }
  });

  // ---------- Личка ----------

  bot.chatType('private').command('id', ctx => ctx.reply(`Ваш Telegram id: ${ctx.from.id}`));

  // Публикации Instagram со статистикой (src/content/): раз в час, только чтение через официальный API
  const review = deps.review ?? (config.anthropicApiKey ? claudeReview({ apiKey: config.anthropicApiKey, model: config.assistantModel }) : undefined);
  const content = createContent({ bot, store, now, log, ig: config.instagram, fetch: deps.fetch, canManage, ownerChat,
    review, reviewTo: config.contentReviewTo,
    plan: deps.plan ?? (config.anthropicApiKey ? claudePlan({ apiKey: config.anthropicApiKey, model: config.assistantModel }) : undefined), trustedIds: config.trustedIds });

  // Подборка недели «тренды и что выгодно привезти» (src/content/trends.ts): заказы, темы из лички, записанные цены
  const trends = createTrends({ bot, store, now, log, pricing: config.orderPricing, to: config.trendsTo, trustedIds: config.trustedIds, ownerChat,
    digest: deps.digest ?? (config.anthropicApiKey ? claudeDigest({ apiKey: config.anthropicApiKey, model: config.assistantModel }) : undefined) });

  // Заказы: клиент присылает ссылки или скриншоты, Алия ведёт заказ кнопками (src/orders/)
  const orders = registerOrders({
    bot, store, now, log, ownerChat, canManage, pricing: config.orderPricing, paymentDetails: config.paymentDetails, fetch: deps.fetch,
    adminChats: async () => [...new Set([await ownerChat(), ...config.trustedIds].filter((x): x is number => !!x))],
  });


  // ---------- Команды админов в группе ----------

  const group = bot.chatType(['group', 'supergroup']);

  group.command(['ban', 'mute', 'unmute', 'unwarn', 'chatid'], async (ctx, next) => {
    const from = ctx.from;
    const anonAdmin = ctx.msg.sender_chat?.id === ctx.chat.id;
    if (!anonAdmin && !(from && await isAdmin(ctx.chat.id, from.id))) return next();
    await del(ctx.chat.id, ctx.msg.message_id);
    const cmd = ctx.msg.text!.split(/[\s@]/)[0].slice(1).toLowerCase();
    if (cmd === 'chatid') return notice(ctx.chat.id, `id этой группы: <code>${ctx.chat.id}</code>`);
    const target = ctx.msg.reply_to_message?.from;
    if (!target || target.is_bot && target.id === bot.botInfo.id) return notice(ctx.chat.id, `Ответьте командой /${cmd} на сообщение нарушителя.`);
    const k = key(ctx.chat.id, target.id);
    if (cmd === 'ban') {
      await del(ctx.chat.id, ctx.msg.reply_to_message!.message_id);
      await bot.api.banChatMember(ctx.chat.id, target.id).catch(() => {});
      return notice(ctx.chat.id, `⛔️ ${who(target)} заблокирован.`);
    }
    if (cmd === 'mute') {
      const minutes = Number(ctx.match) > 0 ? Number(ctx.match) : config.muteMin;
      await mute(ctx.chat.id, target.id, minutes);
      return notice(ctx.chat.id, `🔇 ${who(target)} не может писать ${minutes} мин.`);
    }
    if (cmd === 'unmute') {
      await unmute(ctx.chat.id, target.id);
      return notice(ctx.chat.id, `🔊 ${who(target)} снова может писать.`);
    }
    await store.del(`strikes:${k}`);
    return notice(ctx.chat.id, `Предупреждения ${who(target)} сброшены.`);
  });

  // ---------- Проверка сообщений ----------

  async function violation(chatId: number, msg: Message, user: User, reason: string) {
    await del(chatId, msg.message_id);
    const sk = `strikes:${key(chatId, user.id)}`;
    const n = ((await store.get<number>(sk, now())) ?? 0) + 1; // предупреждения сгорают через сутки
    await store.set(sk, n, now() + DAY_MS);
    log('Нарушение', chatId, user.id, reason, `${n}/${config.strikesToBan}`);
    if (n >= config.strikesToBan) {
      await bot.api.banChatMember(chatId, user.id).catch(() => {});
      return notice(chatId, `⛔️ ${who(user)} заблокирован за повторные нарушения (${esc(reason)}).`);
    }
    return notice(chatId, `⚠️ ${who(user)}, сообщение удалено: ${esc(reason)}. Предупреждение ${n} из ${config.strikesToBan - 1}, дальше блокировка.`);
  }

  group.on('message', async ctx => {
    const msg = ctx.msg;
    const chatId = ctx.chat.id;
    if (!guarded(chatId) || msg.is_automatic_forward) return;
    if (msg.new_chat_members || msg.left_chat_member) return;

    // Сообщение от имени канала
    if (msg.sender_chat) {
      if (msg.sender_chat.id === chatId) return; // анонимный админ
      const uname = ('username' in msg.sender_chat ? msg.sender_chat.username : undefined)?.toLowerCase();
      if (uname && config.allowedUsernames.includes(uname)) return;
      await del(chatId, msg.message_id);
      await bot.api.banChatSenderChat(chatId, msg.sender_chat.id).catch(() => {});
      return notice(chatId, 'Писать от имени каналов здесь нельзя.');
    }
    const user = ctx.from;
    if (!user || await isAdmin(chatId, user.id)) return;
    const k = key(chatId, user.id);
    if (await store.get(`pending:${k}`, now())) return del(chatId, msg.message_id);

    // Флуд
    if (await store.hit(`flood:${k}`, now(), config.floodWindowSec * 1000) > config.floodMax) {
      await store.resetHits(`flood:${k}`);
      await del(chatId, msg.message_id);
      await mute(chatId, user.id, config.muteMin);
      return notice(chatId, `🔇 ${who(user)}, слишком много сообщений подряд. Пауза ${config.muteMin} мин.`);
    }

    const text = msg.text ?? msg.caption ?? '';
    const entities = (msg.entities ?? msg.caption_entities ?? []) as Entity[];

    // Повторы одного и того же текста
    if (text.length >= 5 && await store.hit(`rep:${k}:${fingerprint(text)}`, now(), config.repeatWindowMin * 60_000) >= config.repeatMax) {
      await del(chatId, msg.message_id);
      await mute(chatId, user.id, config.muteMin);
      return notice(chatId, `🔇 ${who(user)}, одно и то же сообщение несколько раз. Пауза ${config.muteMin} мин.`);
    }

    // Пересылка из чужих каналов и групп
    const origin = msg.forward_origin;
    if (origin && (origin.type === 'channel' || origin.type === 'chat')) {
      const c = origin.type === 'channel' ? origin.chat : origin.sender_chat;
      const uname = ('username' in c ? c.username : undefined)?.toLowerCase();
      if (c.id !== chatId && !(uname && config.allowedUsernames.includes(uname))) {
        return violation(chatId, msg, user, 'пересылка из сторонних каналов');
      }
    }

    // Ссылки, в т.ч. кнопки под сообщением
    const urls = extractUrls(text, entities);
    for (const row of msg.reply_markup?.inline_keyboard ?? []) for (const b of row) if ('url' in b && b.url) urls.push(b.url);
    const allowedLinks = [...config.allowedLinks, `t.me/${bot.botInfo.username}`]; // ссылки на самого бота всегда можно
    if (urls.some(u => !isAllowedUrl(u, allowedLinks))) {
      return violation(chatId, msg, user, 'сторонние ссылки запрещены');
    }

    // @упоминания чужих каналов и групп
    for (const m of extractMentions(text, entities)) {
      if (config.allowedUsernames.includes(m) || m === bot.botInfo.username?.toLowerCase()) continue;
      if (await isPublicChat(m)) return violation(chatId, msg, user, 'реклама сторонних каналов');
    }

    // Телефоны и контакты: удаляем, чтобы номер не увидели мошенники. Без предупреждения.
    if (msg.contact || findPhone(text, entities)) {
      await del(chatId, msg.message_id);
      return notice(chatId, `🔒 ${who(user)}, я скрыл сообщение с номером телефона, чтобы его не увидели посторонние. Личные данные лучше отправлять Алии в личные сообщения.`);
    }
  });

  bot.catch(err => log('Ошибка обработки', err.error));

  let lastCleanup = 0;
  /** Отложенные задачи: вызывать раз в несколько секунд (локально) или раз в минуту (Cloudflare cron) */
  async function runJobs() {
    // Первым делом: на бесплатном тарифе у воркера 50 запросов к базе за вызов
    await runSealedImport(store, now(), t => orders.actions.notifyAdmins(t)).then(r => r && log('CRM: перенос заказов', r)).catch(err => log('CRM: перенос заказов не удался', (err as Error).message));
    for (const job of await store.takeDueJobs(now())) {
      const d = job.data as { chatId: number; userId?: number; messageId?: number };
      try {
        if (job.kind === 'delete' && d.messageId) await del(d.chatId, d.messageId);
        if (job.kind === 'captcha' && d.userId) await captchaTimeout(d.chatId, d.userId);
      } catch (err) {
        log('Ошибка задачи', job.kind, (err as Error).message);
      }
    }
    await proposeLessons().catch(err => log('Обучение: ошибка', (err as Error).message));
    await learnFromHistory().catch(err => log('Обучение: ошибка', (err as Error).message));
    await orders.ensureCrmMenu().catch(err => log('CRM: кнопка', (err as Error).message));
    try { await content.sync(); } catch (err) { log('Ошибка сбора публикаций', (err as Error).message); }
    try { await trends.run(); } catch (err) { log('Тренды: ошибка', (err as Error).message); }
    if (now() - lastCleanup > 10 * 60_000) {
      lastCleanup = now();
      await store.cleanup(now());
    }
  }

  return { bot, runJobs, handleInstagram, handleComments, orders: orders.actions, content };
}
