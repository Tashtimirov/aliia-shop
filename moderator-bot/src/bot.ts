import { Bot, type BotConfig, type Context, InlineKeyboard } from 'grammy';
import type { ChatPermissions, Message, User } from 'grammy/types';
import type { Config } from './config.ts';
import { dmSpamReason, extractMentions, extractUrls, findPhone, fingerprint, isAllowedUrl, type Entity } from './filters.ts';
import type { GuardStore } from './store.ts';

export interface Deps {
  config: Config;
  store: GuardStore;
  now?: () => number;
  log?: (...args: unknown[]) => void;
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

  interface Biz { ownerId: number; ownerChatId: number; canDelete: boolean; enabled: boolean }
  const bizKey = (id: string) => `biz:${id}`;

  async function getBiz(id: string): Promise<Biz | null> {
    const cached = await store.get<Biz>(bizKey(id), now());
    if (cached) return cached;
    try {
      const c = await bot.api.getBusinessConnection(id);
      const biz: Biz = { ownerId: c.user.id, ownerChatId: c.user_chat_id, canDelete: !!c.rights?.can_delete_all_messages, enabled: c.is_enabled };
      await store.set(bizKey(id), biz, now() + DAY_MS);
      return biz;
    } catch (err) {
      log('Не удалось получить бизнес-подключение', (err as Error).message);
      return null;
    }
  }

  bot.on('business_connection', async ctx => {
    const c = ctx.businessConnection;
    const biz: Biz = { ownerId: c.user.id, ownerChatId: c.user_chat_id, canDelete: !!c.rights?.can_delete_all_messages, enabled: c.is_enabled };
    await store.set(bizKey(c.id), biz, now() + DAY_MS);
    log('Бизнес-подключение', c.user.id, c.is_enabled ? 'включено' : 'выключено', biz.canDelete ? 'может удалять' : 'без права удаления');
    if (!c.is_enabled) return;
    const text = biz.canDelete
      ? '🛡 Я подключён к вашей личке. Буду удалять явный спам от незнакомцев и присылать сюда, что удалил. Обычные сообщения, ссылки на товары и номера телефонов не трогаю.'
      : '⚠️ Я подключён, но без права удалять сообщения. Включите его: Настройки → Telegram Business → Чат-боты → @' + bot.botInfo.username + ' → разрешить «Удалять сообщения».';
    await bot.api.sendMessage(biz.ownerChatId, text).catch(() => {});
  });

  bot.on(['business_message', 'edited_business_message'], async ctx => {
    const msg = ctx.businessMessage ?? ctx.editedBusinessMessage;
    const connId = msg?.business_connection_id;
    if (!msg || !connId || !msg.from) return;
    const biz = await getBiz(connId);
    log('Сообщение в личке', { from: msg.from.id, owner: biz?.ownerId, enabled: biz?.enabled, canDelete: biz?.canDelete });
    if (!biz?.enabled || msg.from.id === biz.ownerId) return; // свои сообщения Алии не проверяем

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
    if (!reason) return;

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

  bot.chatType('private').command('start', ctx => ctx.reply(
    'Я охраняю группу Алии от спама и мошенников. Заказы и вопросы пишите Алии в личные сообщения.'));
  bot.chatType('private').command('id', ctx => ctx.reply(`Ваш Telegram id: ${ctx.from.id}`));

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
    for (const job of await store.takeDueJobs(now())) {
      const d = job.data as { chatId: number; userId?: number; messageId?: number };
      try {
        if (job.kind === 'delete' && d.messageId) await del(d.chatId, d.messageId);
        if (job.kind === 'captcha' && d.userId) await captchaTimeout(d.chatId, d.userId);
      } catch (err) {
        log('Ошибка задачи', job.kind, (err as Error).message);
      }
    }
    if (now() - lastCleanup > 10 * 60_000) {
      lastCleanup = now();
      await store.cleanup(now());
    }
  }

  return { bot, runJobs };
}
