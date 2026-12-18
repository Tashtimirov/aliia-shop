// Разбор публикаций Алии: Claude смотрит картинку, подпись и цифры (в сравнении с её обычными
// результатами) и пишет короткий разбор: что сработало, что улучшить, идея на следующий раз.
import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_MODEL } from '../assistant/brain.ts';
import type { ContentItem } from './content.ts';
import { KIND_TITLES } from './content.ts';

export type Review = (items: ContentItem[], baseline: Baseline) => Promise<string>;

/** Средние цифры Алии по типам публикаций: с ними сравниваем новую */
export type Baseline = Partial<Record<ContentItem['kind'], { n: number; avg: Record<string, number> }>>;

const KEY_METRICS = ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'replies', 'profile_visits', 'follows', 'link_clicks', 'ig_reels_avg_watch_time'];

export function baseline(items: ContentItem[]): Baseline {
  const out: Baseline = {};
  for (const kind of ['post', 'carousel', 'reel', 'story'] as const) {
    const list = items.filter(i => i.kind === kind && i.metricsAt);
    if (!list.length) continue;
    const avg: Record<string, number> = {};
    for (const k of KEY_METRICS) {
      const vals = list.map(i => i.metrics[k]).filter((v): v is number => typeof v === 'number');
      if (vals.length) avg[k] = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
    }
    out[kind] = { n: list.length, avg };
  }
  return out;
}

const SYSTEM = `Ты контент-стратег Алии, байера из Бангкока. Она выкупает вещи в магазинах Таиланда (Uniqlo, Zara, Labubu/Pop Mart, H&M, Nike, Adidas, косметика) и отправляет русскоязычным клиентам в Россию и по миру. Instagram @aliia.buyer — главный источник клиентов, заказы идут в директ. Цель: больше заказов, рост дохода до 200 000 бат в месяц и дальше.

Тебе дают одну публикацию (или серию сторис за день): картинку, подпись, цифры Meta и её средние цифры по таким же публикациям. Напиши короткий разбор по-русски, тёплым живым тоном, на «ты», как подруга-маркетолог, без канцелярита и без markdown-заголовков (Telegram, простой текст, можно эмодзи):

1. Одно предложение итога: лучше или хуже её обычного, по какой цифре (просмотры, сохранения, репосты, ответы, переходы в профиль).
2. Что сработало (1–2 пункта, конкретно, по картинке/подписи/цифрам).
3. Что улучшить в следующий раз (1–3 конкретных совета: первые слова подписи, призыв написать в директ, цена в рублях, «под заказ до…», обложка рилса, первые 2 секунды, наклейки в сторис — опрос, вопрос, ссылка; хэштеги не главное).
4. Одна идея для следующей публикации.

Не выдумывай цифр, которых нет. Если цифр мало (публикация новая или статистика недоступна), так и скажи и опирайся на картинку и подпись. Не больше 900 знаков.`;

const fmt = (m: Record<string, number>) => Object.entries(m).filter(([k]) => KEY_METRICS.includes(k)).map(([k, v]) => `${k}=${v}`).join(', ') || 'нет данных';

export function describe(items: ContentItem[], base: Baseline): string {
  const kind = items[0].kind;
  const b = base[kind];
  const lines = items.map((it, i) => [
    `${items.length > 1 ? `#${i + 1} ` : ''}${KIND_TITLES[it.kind]}, опубликовано ${it.timestamp}`,
    `Подпись: ${it.caption || '(без подписи)'}`,
    `Цифры: ${fmt(it.metrics)}`,
  ].join('\n'));
  lines.push(b ? `Её средние по типу «${KIND_TITLES[kind]}» (${b.n} шт.): ${fmt(b.avg)}` : 'Средних пока нет: бот только начал собирать статистику.');
  return lines.join('\n\n');
}

export function claudeReview(opts: { apiKey: string; model?: string; client?: Anthropic }): Review {
  const client = opts.client ?? new Anthropic({ apiKey: opts.apiKey });
  const model = opts.model || DEFAULT_MODEL;
  return async (items, base) => {
    const content: Anthropic.Beta.BetaContentBlockParam[] = [];
    for (const it of items.slice(0, 10)) {
      const url = it.thumbnailUrl ?? it.mediaUrl;
      if (url) content.push({ type: 'image', source: { type: 'url', url } });
    }
    content.push({ type: 'text', text: describe(items, base) });
    const response = await client.beta.messages.create({
      model,
      max_tokens: 3000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content }],
    });
    const text = response.content.find(b => b.type === 'text');
    return text && text.type === 'text' ? text.text.trim() : '';
  };
}
