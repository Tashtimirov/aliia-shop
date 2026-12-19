// Фейковый Telegram API для тестов бота
import { createBot } from '../src/bot.ts';
import { DEFAULT_ALLOWED_LINKS, DEFAULT_ALLOWED_USERNAMES, type Config } from '../src/config.ts';
import { MemoryStore } from '../src/store.ts';
import type { Think } from '../src/assistant/brain.ts';
import type { Suggest } from '../src/assistant/learning.ts';
import type { Review } from '../src/content/review.ts';
import type { Plan } from '../src/content/plan.ts';
import type { Digest } from '../src/content/trends.ts';

export const GROUP = -100500, ALIIA = 100, CLIENT = 200, SPAMMER = 300, BOT_ID = 1;
const config: Config = {
  token: 'test', groupIds: [GROUP], trustedIds: [], allowedLinks: DEFAULT_ALLOWED_LINKS,
  allowedUsernames: DEFAULT_ALLOWED_USERNAMES, captchaTimeoutSec: 120, floodMax: 5, floodWindowSec: 10,
  repeatMax: 3, repeatWindowMin: 10, muteMin: 60, strikesToBan: 3, assistantMode: 'off', assistantPauseHours: 12, assistantSince: 0, contentReviewTo: 'trusted', trendsTo: 'trusted',
};

export const user = (id: number, extra: any = {}) => ({ id, is_bot: false, first_name: `U${id}`, ...extra });

export function setup(extra: { think?: Think; suggest?: Suggest; review?: Review; plan?: Plan; digest?: Digest; config?: Partial<Config>; fetch?: typeof fetch } = {}) {
  let clock = 1_700_000_000_000;
  const logs: unknown[][] = [];
  const store = new MemoryStore();
  const { bot, runJobs, handleInstagram, handleComments, orders } = createBot({ config: { ...config, ...extra.config }, store, now: () => clock, log: (...a) => logs.push(a), think: extra.think, suggest: extra.suggest, review: extra.review, plan: extra.plan, digest: extra.digest, fetch: extra.fetch }, {
    botInfo: { id: BOT_ID, is_bot: true, first_name: 'Guard', username: 'aliiabuyer_bot', can_join_groups: true,
      can_read_all_group_messages: true, supports_inline_queries: false, can_connect_to_business: false,
      has_main_web_app: false } as any,
  });
  const calls: { method: string; payload: any }[] = [];
  const publicChats: Record<string, string> = { '@spam_channel': 'channel' };
  let mid = 5000;
  bot.api.config.use(async (_prev, method, payload: any) => {
    calls.push({ method, payload });
    if (method === 'getChatAdministrators') return { ok: true, result: [{ status: 'creator', user: { id: ALIIA } }] } as any;
    if (method === 'getChat') {
      const type = publicChats[payload.chat_id];
      if (payload.chat_id === GROUP) return { ok: true, result: { id: GROUP, type: 'supergroup', permissions: { can_send_messages: true } } } as any;
      return type ? { ok: true, result: { id: -1, type } } as any : { ok: false, error_code: 400, description: 'chat not found' } as any;
    }
    if (method === 'getFile') return { ok: true, result: { file_id: payload.file_id, file_unique_id: 'u', file_path: `docs/${payload.file_id}` } } as any;
    if (method.startsWith('send')) return { ok: true, result: { message_id: ++mid, date: 0, chat: { id: payload.chat_id }, text: payload.text } } as any;
    return { ok: true, result: true } as any;
  });
  let uid = 1;
  const msg = (from: number, text: string, extra: any = {}) => bot.handleUpdate({ update_id: uid++,
    message: { message_id: uid, date: 0, chat: { id: GROUP, type: 'supergroup', title: 'Алия' }, from: user(from), text, ...extra } } as any);
  const join = (member: any, by: number) => bot.handleUpdate({ update_id: uid++,
    message: { message_id: uid, date: 0, chat: { id: GROUP, type: 'supergroup', title: 'Алия' }, from: user(by), new_chat_members: [member] } } as any);
  const cb = (from: number, data: string) => bot.handleUpdate({ update_id: uid++,
    callback_query: { id: String(uid), from: user(from), chat_instance: 'c', data,
      message: { message_id: 1, date: 0, chat: { id: GROUP, type: 'supergroup', title: 'Алия' } } } } as any);
  /** Сообщение в личку с ботом (например, Алия пишет свой вариант ответа) */
  const pm = (from: number, text: string, extra: any = {}) => bot.handleUpdate({ update_id: uid++,
    message: { message_id: uid, date: 0, chat: { id: from, type: 'private', first_name: 'x' }, from: user(from), text, ...extra } } as any);
  const tick = async (ms: number) => {
    clock += ms;
    await runJobs();
  };
  const did = (method: string, pred: (p: any) => boolean = () => true) => calls.some(c => c.method === method && pred(c.payload));
  const lastText = () => calls.filter(c => c.method === 'sendMessage').at(-1)?.payload.text as string;
  const clear = () => { calls.length = 0; };
  const pending = (userId: number) => store.get(`pending:${GROUP}:${userId}`, clock);
  return { bot, handleInstagram, handleComments, orders, store, pending, calls, msg, pm, join, cb, tick, did, lastText, clear, logs };
}

export function biz(extra: Parameters<typeof setup>[0] = {}) {
  const t = setup(extra);
  const CONN = 'conn1', OWNER = ALIIA, OWNER_CHAT = ALIIA, STRANGER = 400;
  const connect = (rights: any = { can_delete_all_messages: true }) => t.bot.handleUpdate({ update_id: 50_000,
    business_connection: { id: CONN, user: user(OWNER), user_chat_id: OWNER_CHAT, date: 0, rights, is_enabled: true } } as any);
  let id = 100;
  const dm = (from: number, text: string, more: any = {}) => t.bot.handleUpdate({ update_id: 50_000 + ++id,
    business_message: { business_connection_id: CONN, message_id: id, date: 0, chat: { id: from === OWNER ? STRANGER : from, type: 'private', first_name: 'x' },
      from: user(from), text, ...more } } as any);
  return { ...t, connect, dm, CONN, OWNER, OWNER_CHAT, STRANGER };
}

