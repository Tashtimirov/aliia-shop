import type { InstagramConfig } from './instagram.ts';
import { DEFAULT_PRICING, type Pricing } from './orders/pricing.ts';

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
  /** ИИ-помощник в личке Алии. Без ключа Claude API помощник выключен */
  anthropicApiKey?: string;
  assistantModel?: string;
  assistantMode: 'off' | 'draft' | 'auto';
  assistantPauseHours: number;
  /** С какого момента помощник работает: с этой даты он изучает ответы Алии в директе (мс) */
  assistantSince: number;
  /** Директ Instagram (необязательно): все четыре секрета должны быть заданы */
  instagram?: InstagramConfig;
  /** Заказы через бота: формула цены (курс, комиссия %, минимум ₽) и реквизиты для оплаты */
  orderPricing?: Pricing;
  paymentDetails?: string;
  /** Кому присылать разборы публикаций: trusted (TRUSTED_IDS, сначала Ильдар), owner (Алия), both, off */
  contentReviewTo: 'trusted' | 'owner' | 'both' | 'off';
  /** Кому присылать подборку трендов по воскресеньям: trusted (TRUSTED_IDS, сначала только Ильдар), owner, both, off */
  trendsTo: 'trusted' | 'owner' | 'both' | 'off';
  /** CRM: реальный курс обмена ₽ за бат (для оценки дохода) и цель дохода в месяц, бат */
  realRate?: number;
  goalThb?: number;
}

export const DEFAULT_ALLOWED_LINKS = [
  't.me/fromthailand_rus', 'telegram.me/fromthailand_rus', 't.me/aliiabuyer_bot',
  'instagram.com/aliia.buyer',
  'uniqlo.com', 'zara.com',
  'cdek.ru', 'lightlogistic.ru',
];
export const DEFAULT_ALLOWED_USERNAMES = ['fromthailand_rus', 'aliiabuyer_bot'];

const nums = (v?: string) => (v ?? '').split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n !== 0);
const strs = (v?: string) => (v ?? '').split(',').map(s => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
const int = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export function loadConfig(env: Record<string, string | undefined>): Config {
  const token = env.GUARD_BOT_TOKEN?.trim();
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
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() || undefined,
    assistantModel: env.ASSISTANT_MODEL?.trim() || undefined,
    assistantMode: (['off', 'draft', 'auto'] as const).find(m => m === env.ASSISTANT_MODE?.trim()) ?? 'draft',
    assistantPauseHours: int(env.ASSISTANT_PAUSE_HOURS, 12),
    assistantSince: Date.parse(env.ASSISTANT_SINCE?.trim() || '2026-12-11T00:00:00Z') || Date.parse('2026-12-11T00:00:00Z'),
    instagram: env.INSTAGRAM_ACCOUNT_ID?.trim() && env.INSTAGRAM_TOKEN?.trim() && env.META_APP_SECRET?.trim() && env.INSTAGRAM_VERIFY_TOKEN?.trim()
      ? {
        accountId: env.INSTAGRAM_ACCOUNT_ID.trim(), token: env.INSTAGRAM_TOKEN.trim(), appSecret: env.META_APP_SECRET.trim(),
        verifyToken: env.INSTAGRAM_VERIFY_TOKEN.trim(), apiBase: env.META_GRAPH_API?.trim() || 'https://graph.facebook.com/v27.0',
      }
      : undefined,
    orderPricing: {
      thbRub: Number(env.ORDER_THB_RUB) > 0 ? Number(env.ORDER_THB_RUB) : DEFAULT_PRICING.thbRub,
      commissionPct: int(env.ORDER_COMMISSION_PCT, DEFAULT_PRICING.commissionPct),
      commissionMinRub: int(env.ORDER_COMMISSION_MIN_RUB, DEFAULT_PRICING.commissionMinRub),
    },
    paymentDetails: env.PAYMENT_DETAILS?.trim() || undefined,
    contentReviewTo: (['trusted', 'owner', 'both', 'off'] as const).find(m => m === env.CONTENT_REVIEW_TO?.trim()) ?? 'trusted',
    trendsTo: (['trusted', 'owner', 'both', 'off'] as const).find(m => m === env.TRENDS_TO?.trim()) ?? 'trusted',
    realRate: Number(env.CRM_REAL_RATE) > 0 ? Number(env.CRM_REAL_RATE) : 2.7,
    goalThb: int(env.CRM_GOAL_THB, 200_000),
  };
}
