import 'dotenv/config';

export interface Config {
  token: string;
  /** Группы, которые бот охраняет. Пусто: любая группа, куда его добавили (id пишется в лог) */
  groupIds: number[];
  /** Доверенные люди помимо админов группы (Telegram id Алии, Ильдара) */
  trustedIds: number[];
  /** Разрешённые ссылки: «домен» или «домен/путь» */
  allowedLinks: string[];
  /** Разрешённые @упоминания каналов и групп (без @) */
  allowedUsernames: string[];
  captchaTimeoutSec: number;
  floodMax: number;
  floodWindowSec: number;
  repeatMax: number;
  repeatWindowMin: number;
  muteMin: number;
  strikesToBan: number;
}

export const DEFAULT_ALLOWED_LINKS = [
  't.me/fromthailand_rus', 'telegram.me/fromthailand_rus', 't.me/alliabuyer_bot',
  'instagram.com/aliia.buyer',
  'uniqlo.com', 'zara.com',
  'cdek.ru', 'lightlogistic.ru',
];
export const DEFAULT_ALLOWED_USERNAMES = ['fromthailand_rus', 'alliabuyer_bot'];

const nums = (v?: string) => (v ?? '').split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n !== 0);
const strs = (v?: string) => (v ?? '').split(',').map(s => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
const int = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.GUARD_BOT_TOKEN;
  if (!token) throw new Error('Нет GUARD_BOT_TOKEN в .env (токен бота-модератора от @BotFather)');
  return {
    token,
    groupIds: nums(env.GROUP_IDS),
    trustedIds: nums(env.TRUSTED_IDS),
    allowedLinks: [...DEFAULT_ALLOWED_LINKS, ...strs(env.EXTRA_ALLOWED_LINKS)],
    allowedUsernames: [...DEFAULT_ALLOWED_USERNAMES, ...strs(env.EXTRA_ALLOWED_USERNAMES)],
    captchaTimeoutSec: int(env.CAPTCHA_TIMEOUT_SEC, 120),
    floodMax: int(env.FLOOD_MAX, 5),
    floodWindowSec: int(env.FLOOD_WINDOW_SEC, 10),
    repeatMax: int(env.REPEAT_MAX, 3),
    repeatWindowMin: int(env.REPEAT_WINDOW_MIN, 10),
    muteMin: int(env.MUTE_MIN, 60),
    strikesToBan: int(env.STRIKES_TO_BAN, 3),
  };
}
