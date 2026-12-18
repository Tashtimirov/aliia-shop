// Сбор постов, рилсов и сторис Алии со статистикой. Раз в час бот смотрит, что нового вышло в
// @aliia.buyer, и обновляет цифры: у сторис — пока они живы (Meta хранит их статистику только сутки),
// у постов и рилсов — первую неделю. Всё лежит в базе бота; /content показывает сводку.
// Через сутки после выхода поста или рилса Claude пишет короткий разбор с советами; сторис за день
// разбираются одним сообщением вечером. Разборы получают TRUSTED_IDS (сначала Ильдар) или Алия: CONTENT_REVIEW_TO.
import type { Bot, Context } from 'grammy';
import type { InstagramConfig } from '../instagram.ts';
import type { GuardStore } from '../store.ts';
import { fetchInsights, listMedia, listStories, type ContentKind, type IgMedia } from './igContent.ts';
import { baseline, type Review } from './review.ts';
import type { Plan } from './plan.ts';

export interface ContentItem extends IgMedia {
  metrics: Record<string, number>;
  /** Когда обновили цифры, мс */
  metricsAt?: number;
  /** Когда бот впервые увидел публикацию, мс */
  seenAt: number;
  /** Когда отправили разбор, мс */
  reviewedAt?: number;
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
  /** Разбор публикаций (Claude). Без ключа Claude разборов нет, только статистика */
  review?: Review;
  /** Контент-план на неделю (Claude), приходит тем же людям, что и разборы */
  plan?: Plan;
  reviewTo: 'trusted' | 'owner' | 'both' | 'off';
  trustedIds: number[];
}

const HOUR = 3600_000, DAY = 24 * HOUR;
export const SYNC_EVERY = HOUR;
const KEEP = 400 * DAY;
const MAX_IDS = 300;
/** Посты и рилсы набирают просмотры примерно неделю: потом цифры почти не меняются */
const POST_TRACK_DAYS = 7;
const POST_REFRESH = 6 * HOUR;

const itemKey = (id: string) => `ct:item:${id}`;
/** Пост разбираем через сутки (цифры успевают набраться), но не старше недели */
const REVIEW_AFTER = DAY, REVIEW_MAX_AGE = 7 * DAY;
/** Сторис за день разбираем вечером в 21:00 по Бангкоку (14:00 UTC), пока картинки ещё доступны */
const STORY_REVIEW_HOUR_UTC = 14;
const MAX_REVIEWS_PER_RUN = 2;
/** Контент-план: воскресенье, 18:00 по Бангкоку (11:00 UTC) */
const PLAN_DAY_UTC = 0, PLAN_HOUR_UTC = 11;
const bangkokDate = (ms: number) => new Date(ms + 7 * HOUR).toISOString().slice(0, 10);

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
  async function sync(force = false, withTasks = true): Promise<ContentItem[]> {
    const ig = d.ig;
    if (!ig) return [];
    if (withTasks) await runTasks();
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
    await reviewDue();
    await planDue();
    return fresh;
  }

  async function recipients(): Promise<number[]> {
    const to = new Set<number>();
    if (d.reviewTo === 'trusted' || d.reviewTo === 'both') d.trustedIds.forEach(id => to.add(id));
    if (d.reviewTo === 'owner' || d.reviewTo === 'both') { const o = await d.ownerChat(); if (o) to.add(o); }
    return [...to];
  }

  /** Разобрать публикации и отправить разбор. Возвращает false, если отправлять некому или нечем */
  async function sendReview(list: ContentItem[], all: ContentItem[], chatIds?: number[]): Promise<boolean> {
    if (!d.review || !list.length) return false;
    const to = chatIds ?? await recipients();
    if (!to.length) { log('Контент: разбор некому отправить (TRUSTED_IDS пуст?)'); return false; }
    const text = await d.review(list, baseline(all.filter(x => !list.includes(x))));
    if (!text) return false;
    const first = list[0];
    const title = first.kind === 'story'
      ? `📝 Разбор сторис за день (${list.length} шт.)`
      : `📝 Разбор: ${KIND_TITLES[first.kind].toLowerCase()} ${first.caption ? `«${first.caption.replace(/\s+/g, ' ').slice(0, 40)}${first.caption.length > 40 ? '…' : ''}»` : ''}`;
    const body = [title, '', text, ...first.kind !== 'story' ? ['', line(first)] : []].join('\n');
    for (const chat of to) await d.bot.api.sendMessage(chat, body, { link_preview_options: { is_disabled: true } }).catch(err => log('Контент: не отправил разбор', chat, (err as Error).message));
    if (!chatIds) for (const it of list) await store.set(itemKey(it.id), { ...it, reviewedAt: now() }, now() + KEEP);
    return true;
  }

  /** Собрать план и отправить. chatIds — только спросившему (команда /plan) */
  async function sendPlan(chatIds?: number[]): Promise<boolean> {
    if (!d.plan) return false;
    const to = chatIds ?? await recipients();
    if (!to.length) return false;
    const month = (await items(120)).filter(it => now() - Date.parse(it.timestamp) < 28 * DAY);
    const text = await d.plan(month, bangkokDate(now()));
    if (!text) return false;
    for (const chat of to) await d.bot.api.sendMessage(chat, `🗓 Контент-план на неделю\n\n${text}`, { link_preview_options: { is_disabled: true } })
      .catch(err => log('Контент: не отправил план', chat, (err as Error).message));
    return true;
  }

  async function planDue() {
    if (!d.plan || d.reviewTo === 'off') return;
    const t = new Date(now());
    if (t.getUTCDay() !== PLAN_DAY_UTC || t.getUTCHours() !== PLAN_HOUR_UTC) return;
    const key = `ct:plan:${bangkokDate(now())}`;
    if (await store.get(key, now())) return;
    await store.set(key, 1, now() + 8 * DAY);
    try { await sendPlan(); } catch (err) { log('Контент: ошибка плана', (err as Error).message); }
  }

  d.bot.chatType('private').command('plan', async ctx => {
    if (!await d.canManage(ctx.from.id) && ctx.from.id !== await d.ownerChat()) return;
    if (!d.plan) return ctx.reply('Контент-план не настроен: нужен секрет ANTHROPIC_API_KEY.');
    await queue({ action: 'plan', chatId: ctx.chat.id });
    return ctx.reply('Собираю план на неделю, пришлю через 1–2 минуты.');
  });

  async function reviewDue() {
    if (!d.review || d.reviewTo === 'off') return;
    const all = await items(60);
    const age = (it: ContentItem) => now() - Date.parse(it.timestamp);
    const posts = all.filter(it => it.kind !== 'story' && !it.reviewedAt && age(it) >= REVIEW_AFTER && age(it) < REVIEW_MAX_AGE);
    let done = 0;
    for (const it of posts) {
      if (done >= MAX_REVIEWS_PER_RUN) break;
      try { if (await sendReview([it], all)) done++; else break; }
      catch (err) { log('Контент: ошибка разбора', it.id, (err as Error).message); break; }
    }
    const hour = new Date(now()).getUTCHours();
    if (hour !== STORY_REVIEW_HOUR_UTC) return;
    const stories = all.filter(it => it.kind === 'story' && !it.reviewedAt && age(it) < DAY).reverse();
    if (stories.length) {
      try { await sendReview(stories, all); } catch (err) { log('Контент: ошибка разбора сторис', (err as Error).message); }
    }
  }

  d.bot.chatType('private').command('content', async ctx => {
    if (!await d.canManage(ctx.from.id) && ctx.from.id !== await d.ownerChat()) return;
    if (!d.ig) return ctx.reply('Instagram не подключён: нужны секреты INSTAGRAM_* в настройках воркера.');
    const arg = ctx.match ?? '';
    // Долгие действия (запросы к Instagram, Claude) Телеграм не ждёт дольше 10 с: ставим в очередь,
    // их выполнит cron в течение минуты, а сейчас сразу отвечаем
    if (/разбор|review/i.test(arg)) {
      if (!d.review) return ctx.reply('Разборы не настроены: нужен секрет ANTHROPIC_API_KEY.');
      await queue({ action: 'review', chatId: ctx.chat.id });
      return ctx.reply('Разберу последнюю публикацию и пришлю через 1–2 минуты.');
    }
    if (/обнов|sync|refresh/i.test(arg)) {
      await queue({ action: 'refresh', chatId: ctx.chat.id });
      return ctx.reply('Обновляю цифры из Instagram, пришлю сводку через 1–2 минуты.');
    }
    return ctx.reply(await summary(), { link_preview_options: { is_disabled: true } });
  });

  async function summary(): Promise<string> {
    const list = await items(10);
    const err = await store.get<string>('ct:error', now());
    const text = list.length
      ? ['📊 Последние публикации @aliia.buyer', '', ...list.map(line), '', 'Цифры обновляются раз в час. «/content обновить» — прямо сейчас.']
      : ['Пока ни одной публикации не собрано. Бот смотрит Instagram раз в час, «/content обновить» — сейчас.'];
    if (err) text.push('', `⚠️ Последняя ошибка Instagram: ${err}`);
    if (d.review && d.reviewTo !== 'off') {
      const to = await recipients();
      text.push('', to.length ? `Разборы публикаций приходят: ${d.reviewTo === 'trusted' ? 'доверенным (TRUSTED_IDS)' : d.reviewTo === 'owner' ? 'Алие' : 'Алие и доверенным'}. «/content разбор» — разобрать последнюю сейчас.` : 'Разборы некому отправлять: впишите свой id (/id) в TRUSTED_IDS.');
    }
    return text.join('\n');
  }

  interface Task { action: 'refresh' | 'review' | 'plan'; chatId: number }

  async function queue(t: Task) {
    const list = (await store.get<Task[]>('ct:tasks', now())) ?? [];
    // Повтор той же команды (или повторная доставка от Телеграма) не ставит задачу дважды
    if (!list.some(x => x.action === t.action && x.chatId === t.chatId)) list.push(t);
    await store.set('ct:tasks', list.slice(-20), now() + DAY);
  }

  /** Выполнить задачи из команд. Вызывается из cron (там нет 10-секундного лимита Телеграма) */
  async function runTasks() {
    const list = (await store.get<Task[]>('ct:tasks', now())) ?? [];
    if (!list.length) return;
    await store.del('ct:tasks');
    const say = (chat: number, text: string) => d.bot.api.sendMessage(chat, text, { link_preview_options: { is_disabled: true } }).catch(err => log('Контент: не отправил', (err as Error).message));
    for (const t of list) {
      try {
        if (t.action === 'refresh') { await sync(true, false); await say(t.chatId, await summary()); }
        if (t.action === 'plan' && !await sendPlan([t.chatId])) await say(t.chatId, 'Не получилось собрать план, попробуйте позже.');
        if (t.action === 'review') {
          const all = await items(60);
          const last = all.find(it => it.kind !== 'story') ?? all[0];
          if (!last) await say(t.chatId, 'Пока нечего разбирать: публикации ещё не собраны. Попробуйте «/content обновить».');
          else if (!await sendReview([last], all, [t.chatId])) await say(t.chatId, 'Не получилось сделать разбор, попробуйте позже.');
        }
      } catch (err) {
        log('Контент: ошибка задачи', t.action, (err as Error).message);
        await say(t.chatId, `Не получилось: ${(err as Error).message}`);
      }
    }
  }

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
