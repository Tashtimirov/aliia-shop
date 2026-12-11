// Разбор предложения о съёмке: Claude читает текст или скриншот кастинга (из Line, Facebook, Instagram)
// и достаёт из него факты. Решение «выгодно / не выгодно / подозрительно» принимает castings.ts по правилам.
import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_MODEL } from '../assistant/brain.ts';

export type Place = 'pattaya' | 'bangkok' | 'nearby' | 'far' | 'abroad' | 'unknown';

export interface CastingFacts {
  /** Коротко, что за работа: «Реклама кондиционера (TVC)» */
  title: string;
  kind: 'tvc' | 'commercial_photo' | 'fashion' | 'catalog' | 'film' | 'extra' | 'event' | 'influencer' | 'other';
  place: Place;
  /** Город или студия как в объявлении */
  location: string;
  /** Даты кастинга, примерки, съёмки как в объявлении */
  dates: string;
  /** Гонорар в батах за всю работу (без прав), как в объявлении; null, если не указан */
  budgetThb: number | null;
  /** Гонорар уже «на руки» (in hand / net)? */
  inHand: boolean;
  /** Отдельная оплата за права на использование, бат; null, если нет */
  usageThb: number | null;
  /** Процент агента и налог, если указаны */
  agencyFeePct: number | null;
  taxPct: number | null;
  /** Права: срок, страна, носители */
  usage: string;
  /** Оплачены ли дорога и проживание (для дальних мест); null, если не сказано */
  travelPaid: boolean | null;
  /** Кто прислал: имя агента, агентство, контакт */
  agent: string;
  agency: string;
  /** Красные флаги по чек-листу безопасности, по-русски, коротко */
  redFlags: string[];
  /** 1–2 предложения по-русски: что важно знать Ильдару */
  summary: string;
}

export interface CastingInput { text?: string; image?: { data: string; mediaType: 'image/jpeg' | 'image/png' | 'image/webp' } }
export type Analyze = (input: CastingInput) => Promise<CastingFacts | null>;

const SYSTEM = `Ты помогаешь Ильдару отбирать предложения о съёмках для его жены Алии. Алия — модель и актриса рекламы, живёт в Паттайе, часто ездит на кастинги в Бангкок (около 2 часов). Внешность европейская. Предложения приходят от агентов в Line, из групп Facebook и в Instagram, обычно на английском, иногда на тайском или русском.

Тебе дают текст объявления или скриншот. Достань факты строго из объявления, ничего не выдумывай. Если чего-то нет, ставь null или пустую строку.

place: pattaya (Паттайя, Джомтьен, На Джомтьен), bangkok, nearby (Чонбури, Си Рача, Районг, Бангсаен — до 1,5 ч от Паттайи), far (Пхукет, Хуахин, Чиангмай, Самуи, Краби и другие дальние места в Таиланде), abroad (другая страна), unknown.

budgetThb — гонорар за работу (за день или за проект, как написано). Если указано «Budget 20,000 THB (-20% modeling fee, -5% tax) = 15,200», то budgetThb=20000, agencyFeePct=20, taxPct=5, inHand=false. Если «2,000 THB in hand», то budgetThb=2000, inHand=true. Отдельную сумму за права (media fee, usage) пиши в usageThb.

redFlags — только реальные признаки из объявления, по-русски, каждый до 8 слов:
- просят деньги с модели (фотопробы, портфолио, регистрация, обучение, доставка «бесплатных» вещей);
- бесплатная «эксклюзивная» съёмка на вилле, вечеринка после съёмки, без гонорара и бренда;
- кастинг в номере отеля, съёмка в белье или прозрачном, когда работа не про бельё;
- очень большой бюджет без кастинга и без деталей, нет названия продукта или бренда;
- работа за границей с перелётом, особенно Мьянма, Камбоджа, Лаос, приграничные районы;
- просят паспорт или банковские данные до подтверждения;
- срочность и давление («ответь за час», «только сегодня»), если вместе с другими признаками.
Обычная срочность кастинга («urgent casting today») сама по себе не флаг.

summary — 1–2 предложения по-русски для Ильдара: что за работа и главное условие.`;

const SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    kind: { type: 'string', enum: ['tvc', 'commercial_photo', 'fashion', 'catalog', 'film', 'extra', 'event', 'influencer', 'other'] },
    place: { type: 'string', enum: ['pattaya', 'bangkok', 'nearby', 'far', 'abroad', 'unknown'] },
    location: { type: 'string' },
    dates: { type: 'string' },
    budgetThb: { type: ['number', 'null'] },
    inHand: { type: 'boolean' },
    usageThb: { type: ['number', 'null'] },
    agencyFeePct: { type: ['number', 'null'] },
    taxPct: { type: ['number', 'null'] },
    usage: { type: 'string' },
    travelPaid: { type: ['boolean', 'null'] },
    agent: { type: 'string' },
    agency: { type: 'string' },
    redFlags: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
  required: ['title', 'kind', 'place', 'location', 'dates', 'budgetThb', 'inHand', 'usageThb', 'agencyFeePct', 'taxPct', 'usage', 'travelPaid', 'agent', 'agency', 'redFlags', 'summary'],
  additionalProperties: false,
} as const;

export function claudeAnalyze(opts: { apiKey: string; model?: string; client?: Anthropic }): Analyze {
  const client = opts.client ?? new Anthropic({ apiKey: opts.apiKey });
  const model = opts.model || DEFAULT_MODEL;
  return async input => {
    const content: Anthropic.Beta.BetaContentBlockParam[] = [];
    if (input.image) content.push({ type: 'image', source: { type: 'base64', media_type: input.image.mediaType, data: input.image.data } });
    content.push({ type: 'text', text: input.text?.trim() ? `Объявление:\n${input.text.trim()}` : 'Объявление на скриншоте.' });
    const response = await client.beta.messages.create({
      model,
      max_tokens: 4000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content }],
    });
    if (response.stop_reason === 'refusal') return null;
    const text = response.content.find(b => b.type === 'text');
    if (!text || text.type !== 'text') return null;
    try { return JSON.parse(text.text) as CastingFacts; } catch { return null; }
  };
}
