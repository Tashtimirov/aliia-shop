// Контент-план на неделю: раз в неделю (воскресенье, 18:00 по Бангкоку) Claude смотрит, что у Алии
// сработало за последние 4 недели, учитывает сезон и распродажи и предлагает план на 7 дней с идеями.
import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_MODEL } from '../assistant/brain.ts';
import type { ContentItem } from './content.ts';
import { KIND_TITLES } from './content.ts';

export type Plan = (items: ContentItem[], today: string) => Promise<string>;

const SYSTEM = `Ты контент-стратег Алии, байера из Бангкока (Instagram @aliia.buyer, Telegram-канал Shop.Thailand). Она выкупает вещи в магазинах Таиланда и отправляет русскоязычным клиентам в Россию и по миру, комиссия около 30 %, доставка СДЭК около 2 недель. Instagram — главный источник клиентов, заказы идут в директ.

Что известно о её аудитории (анализ директа за 3 года): больше всего заказывают Uniqlo (флис, пуховики, брюки, Heattech; осень–зима — пик), Labubu/Pop Mart, Zara, H&M, Adidas, Nike, косметику Chanel. Лучше всего у неё заходят рилсы-примерки Uniqlo (десятки тысяч просмотров), лайфстайл Бангкока и личный бренд «модель 39 лет»; рилсы только с товаром без неё слабее. Проблема бизнеса — сезонность: вне сезона Uniqlo заказов мало. Цель: 200 000 бат дохода в месяц и дальше.

Составь контент-план на 7 дней начиная с указанной даты. Учитывай сезон и даты (распродажи 11.11, 12.12, Чёрная пятница, Новый год, китайский Новый год, 14 февраля, 8 Марта, летние скидки Uniqlo, жара в Таиланде и холод в России) и её цифры за последние недели: повторяй то, что сработало, меньше того, что не сработало.

Формат: простой текст для Telegram, без markdown-заголовков и таблиц, по-русски, на «ты», тёпло и коротко. Сначала 2–3 строки «что показала неделя» по цифрам (если цифр мало — так и скажи). Затем по дням: «Пн 15.12 — Рилс: …» с темой, первой фразой/хуком и призывом (например «пиши "хочу" в директ»). Каждый день: 1 публикация в ленту или рилс и 2–4 сторис-идеи (опрос, вопрос, «под заказ до…», отзыв клиента, закулисье выкупа). В конце «3 идеи-тренда» под текущий сезон, которые можно снять в Бангкоке. Не обещай клиентам скидок и цен от её имени, цифры не выдумывай. Не больше 2500 знаков.`;

export function summarize(items: ContentItem[]): string {
  if (!items.length) return 'Статистики публикаций пока нет: бот только начал её собирать.';
  const score = (it: ContentItem) => it.metrics.views ?? it.metrics.reach ?? 0;
  return items.map(it => {
    const m = it.metrics;
    const nums = ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'replies', 'profile_visits', 'follows']
      .filter(k => typeof m[k] === 'number').map(k => `${k}=${m[k]}`).join(', ');
    return `${it.timestamp.slice(0, 10)} ${KIND_TITLES[it.kind]} [${score(it)}]: ${(it.caption || '(без подписи)').replace(/\s+/g, ' ').slice(0, 120)} — ${nums || 'нет цифр'}`;
  }).join('\n');
}

export function claudePlan(opts: { apiKey: string; model?: string; client?: Anthropic }): Plan {
  const client = opts.client ?? new Anthropic({ apiKey: opts.apiKey });
  const model = opts.model || DEFAULT_MODEL;
  return async (items, today) => {
    const response = await client.beta.messages.create({
      model,
      max_tokens: 6000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content: `Сегодня ${today}. Публикации Алии за последние 4 недели (в скобках просмотры):\n${summarize(items)}` }],
    });
    const text = response.content.find(b => b.type === 'text');
    return text && text.type === 'text' ? text.text.trim() : '';
  };
}
