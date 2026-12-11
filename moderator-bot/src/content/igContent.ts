// Посты, рилсы и сторис @aliia.buyer и их статистика через официальный Instagram Graph API
// (тот же токен приложения Aliia Assistant, что и для директа; разрешение instagram_manage_insights).
// Только чтение: ничего не публикует и не меняет в аккаунте.
import type { InstagramConfig } from '../instagram.ts';

type Fetch = typeof fetch;

export type ContentKind = 'post' | 'carousel' | 'reel' | 'story';

export interface IgMedia {
  id: string;
  kind: ContentKind;
  caption: string;
  permalink?: string;
  /** Время публикации, ISO */
  timestamp: string;
  likes?: number;
  comments?: number;
  /** Картинка (у видео обложка): для разбора Claude. Ссылки Meta временные */
  mediaUrl?: string;
  thumbnailUrl?: string;
}

/** Метрики по типам (справочник Meta «Instagram Media Insights», v27). impressions устарел, вместо него views */
export const METRICS: Record<ContentKind, string[]> = {
  post: ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions', 'follows', 'profile_visits'],
  carousel: ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions', 'follows', 'profile_visits'],
  reel: ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions', 'ig_reels_avg_watch_time', 'reels_skip_rate'],
  story: ['views', 'reach', 'replies', 'shares', 'total_interactions', 'follows', 'profile_visits', 'link_clicks'],
};

interface RawMedia {
  id?: string; caption?: string; media_type?: string; media_product_type?: string;
  permalink?: string; timestamp?: string; like_count?: number; comments_count?: number; media_url?: string; thumbnail_url?: string;
}

export function kindOf(m: RawMedia): ContentKind {
  if (m.media_product_type === 'STORY') return 'story';
  if (m.media_product_type === 'REELS') return 'reel';
  if (m.media_type === 'CAROUSEL_ALBUM') return 'carousel';
  return 'post';
}

const FIELDS = 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count,media_url,thumbnail_url';

async function getJson<T>(url: string, cfg: InstagramConfig, f: Fetch): Promise<T> {
  const res = await f(url, { headers: { authorization: `Bearer ${cfg.token}` } });
  const data = await res.json().catch(() => ({})) as T & { error?: { message?: string; code?: number } };
  if (!res.ok || data.error) {
    const err = new Error(`Instagram: ${data.error?.message ?? res.status}`) as Error & { code?: number };
    err.code = data.error?.code;
    throw err;
  }
  return data;
}

function toMedia(m: RawMedia): IgMedia | null {
  if (!m.id || !m.timestamp) return null;
  return {
    id: m.id, kind: kindOf(m), caption: (m.caption ?? '').trim(), permalink: m.permalink, timestamp: m.timestamp,
    likes: m.like_count, comments: m.comments_count,
    mediaUrl: m.media_type === 'VIDEO' ? undefined : m.media_url, thumbnailUrl: m.thumbnail_url,
  };
}

/** Последние публикации ленты (посты, карусели, рилсы), новые первыми */
export async function listMedia(cfg: InstagramConfig, limit = 12, f: Fetch = fetch): Promise<IgMedia[]> {
  const data = await getJson<{ data?: RawMedia[] }>(`${cfg.apiBase}/${cfg.accountId}/media?fields=${FIELDS}&limit=${limit}`, cfg, f);
  return (data.data ?? []).map(toMedia).filter((m): m is IgMedia => !!m);
}

/** Сторис, которые сейчас висят (Meta отдаёт только последние 24 часа) */
export async function listStories(cfg: InstagramConfig, f: Fetch = fetch): Promise<IgMedia[]> {
  const data = await getJson<{ data?: RawMedia[] }>(`${cfg.apiBase}/${cfg.accountId}/stories?fields=${FIELDS}`, cfg, f);
  return (data.data ?? []).map(m => toMedia({ ...m, media_product_type: 'STORY' })).filter((m): m is IgMedia => !!m);
}

type InsightsResponse = { data?: { name?: string; values?: { value?: unknown }[]; total_value?: { value?: unknown } }[] };

function parseInsights(data: InsightsResponse): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of data.data ?? []) {
    const v = d.total_value?.value ?? d.values?.[0]?.value;
    if (d.name && typeof v === 'number') out[d.name] = v;
  }
  return out;
}

/**
 * Статистика одной публикации. Сначала одним запросом; если Meta отказала (например, у сторис
 * метрика меньше 5 даёт ошибку 10), запрашиваем по одной метрике и пропускаем недоступные.
 */
export async function fetchInsights(cfg: InstagramConfig, m: IgMedia, f: Fetch = fetch): Promise<Record<string, number>> {
  const url = (metrics: string[]) => `${cfg.apiBase}/${m.id}/insights?metric=${metrics.join(',')}`;
  const metrics = METRICS[m.kind];
  try {
    return parseInsights(await getJson<InsightsResponse>(url(metrics), cfg, f));
  } catch (err) {
    const code = (err as { code?: number }).code;
    // Нет прав или токен испорчен: дальше по одной спрашивать бессмысленно
    if (code === 190 || (code !== undefined && code >= 200 && code < 300)) throw err;
    const out: Record<string, number> = {};
    let lastErr: unknown = err;
    for (const metric of metrics) {
      try { Object.assign(out, parseInsights(await getJson<InsightsResponse>(url([metric]), cfg, f))); }
      catch (e) { lastErr = e; }
    }
    if (!Object.keys(out).length) throw lastErr;
    return out;
  }
}
