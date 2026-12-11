// Сбор постов, рилсов и сторис Алии со статистикой. Раз в час бот смотрит, что нового вышло в
// @aliia.buyer, и обновляет цифры: у сторис — пока они живы (Meta хранит их статистику только сутки),
// у постов и рилсов — первую неделю. Всё лежит в базе бота; /content показывает сводку.
// Это основа для разбора публикаций с советами и контент-плана (следующие шаги).
import type { Bot, Context } from 'grammy';
import type { InstagramConfig } from '../instagram.ts';
import type { GuardStore } from '../store.ts';
import { fetchInsights, listMedia, listStories, type ContentKind, type IgMedia } from './igContent.ts';

export interface ContentItem extends IgMedia {
  metrics: Record<string, number>;
  /** Когда обновили цифры, мс */
  metricsAt?: number;
  /** Когда бот впервые увидел публикацию, мс */
  seenAt: number;
}

export interface ContentDeps {
  bot: Bot<Context>;
  store: GuardStore;
  now: () => number;
  log: (...args: unknown[]) => void;
  ig?: InstagramConfig;
  fetch?: typeof fetch;
  canManage: (userId: number) => Promise<boolean>;
  ownerChat: () => Promise<number | null>;
}

const HOUR = 3600_000, DAY = 24 * HOUR;
export const SYNC_EVERY = HOUR;
const KEEP = 400 * DAY;
const MAX_IDS = 300;
/** Посты и рилсы набирают просмотры примерно неделю: потом цифры почти не меняются */
const POST_TRACK_DAYS = 7;
const POST_REFRESH = 6 * HOUR;

const itemKey = (id: string) => `ct:item:${id}`;

export const KIND_TITLES: Record<ContentKind, string> = { post: 'Пост', carousel: 'Карусель', reel: 'Рилс', story: 'Сторис' };

export function createContent(d: ContentDeps) {
  const { store, now, log } = d;
  const f = d.fetch ?? fetch;

  async function ids(): Promise<string[]> { return (await store.get<string[]>('ct:ids', now())) ?? []; }

  async function items(limit = 20): Promise<ContentItem[]> {
    const list = (await ids()).slice(0, limit);
    const map = await store.getMany<ContentItem>(list.map(itemKey), now());
    return list.map(id => map.get(itemKey(id))).filter((x): x is ContentItem => !!x);
  }

  function needsRefresh(it: ContentItem | null, m: IgMedia): boolean {
    if (!it?.metricsAt) return true;
    if (m.kind === 'story') return true; // живая сторис: каждый час, пока не пропала
    const age = now() - Date.parse(m.timestamp);
    return age < POST_TRACK_DAYS * DAY && now() - it.metricsAt >= POST_REFRESH;
  }

  /**
   * Один проход синхронизации. Возвращает публикации, которые бот увидел впервые.
   * Вызывается из cron раз в минуту, но к Instagram ходит не чаще раза в час.
   */
  async function sync(force = false): Promise<ContentItem[]> {
    const ig = d.ig;
    if (!ig) return [];
    const last = (await store.get<number>('ct:lastsync', now())) ?? 0;
    if (!force && now() - last < SYNC_EVERY) return [];
    await store.set('ct:lastsync', now(), now() + KEEP);

    let media: IgMedia[];
    try {
      const [feed, stories] = await Promise.all([listMedia(ig, 12, f), listStories(ig, f)]);
      media = [...stories, ...feed];
      await store.del('ct:error');
    } catch (err) {
      const msg = (err as Error).message;
      log('Контент: не получил публикации', msg);
      await store.set('ct:error', msg, now() + KEEP);
      return [];
    }

    const known = await ids();
    const fresh: ContentItem[] = [];
    for (const m of media) {
      const old = await store.get<ContentItem>(itemKey(m.id), now());
      const it: ContentItem = { ...old, ...m, metrics: old?.metrics ?? {}, seenAt: old?.seenAt ?? now() };
      if (needsRefresh(old, m)) {
        try {
          it.metrics = { ...it.metrics, ...await fetchInsights(ig, m, f) };
          it.metricsAt = now();
        } catch (err) {
          const msg = (err as Error).message;
          log('Контент: нет статистики', m.id, msg);
          await store.set('ct:error', `статистика: ${msg}`, now() + KEEP);
        }
      }
      await store.set(itemKey(m.id), it, now() + KEEP);
      if (!old) fresh.push(it);
    }
    if (fresh.length) {
      const next = [...fresh.map(x => x.id), ...known.filter(id => !fresh.some(x => x.id === id))];
      // Новые первыми по времени публикации
      const all = await store.getMany<ContentItem>(next.map(itemKey), now());
      next.sort((a, b) => Date.parse(all.get(itemKey(b))?.timestamp ?? '0') - Date.parse(all.get(itemKey(a))?.timestamp ?? '0'));
      await store.set('ct:ids', next.slice(0, MAX_IDS), now() + KEEP);
    }
    return fresh;
  }

  d.bot.chatType('private').command('content', async ctx => {
    if (!await d.canManage(ctx.from.id) && ctx.from.id !== await d.ownerChat()) return;
    if (!d.ig) return ctx.reply('Instagram не подключён: нужны секреты INSTAGRAM_* в настройках воркера.');
    if (/обнов|sync|refresh/i.test(ctx.match ?? '')) await sync(true);
    const list = await items(10);
    const err = await store.get<string>('ct:error', now());
    const text = list.length
      ? ['📊 Последние публикации @aliia.buyer', '', ...list.map(line), '', 'Цифры обновляются раз в час. «/content обновить» — прямо сейчас.']
      : ['Пока ни одной публикации не собрано. Бот смотрит Instagram раз в час, «/content обновить» — сейчас.'];
    if (err) text.push('', `⚠️ Последняя ошибка Instagram: ${err}`);
    return ctx.reply(text.join('\n'), { link_preview_options: { is_disabled: true } });
  });

  return { sync, items };
}

const num = (n?: number) => n === undefined ? '—' : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n);

/** Одна строка сводки: тип, дата, начало подписи, главные цифры */
export function line(it: ContentItem): string {
  const m = it.metrics;
  const date = new Date(it.timestamp).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', timeZone: 'Asia/Bangkok' });
  const cap = it.caption ? `«${it.caption.replace(/\s+/g, ' ').slice(0, 40)}${it.caption.length > 40 ? '…' : ''}»` : '';
  const parts = [`👁 ${num(m.views)}`, `охват ${num(m.reach)}`];
  if (it.kind === 'story') parts.push(`ответы ${num(m.replies)}`, `переходы в профиль ${num(m.profile_visits)}`);
  else parts.push(`❤️ ${num(m.likes ?? it.likes)}`, `💬 ${num(m.comments ?? it.comments)}`, `сохр. ${num(m.saved)}`, `репосты ${num(m.shares)}`);
  return `${KIND_TITLES[it.kind]} ${date} ${cap}\n   ${parts.join(' · ')}${it.permalink ? `\n   ${it.permalink}` : ''}`;
}
