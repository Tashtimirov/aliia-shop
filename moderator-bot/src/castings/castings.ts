// Съёмки для Алии: Алия или Ильдар пересылают боту кастинг (текст из Line/Facebook/Instagram или скриншот),
// Claude достаёт факты, бот считает гонорар «на руки», сверяет с порогами и красными флагами
// и присылает Ильдару карточку: «Выгодно / Не выгодно / Подозрительно» с кнопками «Показать Алие» и «Отказ».
// Бот ничего не читает в Line и Facebook сам: только то, что ему переслали (без риска блокировок).
import { type Bot, type Context, InlineKeyboard } from 'grammy';
import type { GuardStore } from '../store.ts';
import type { Analyze, CastingFacts, CastingInput, Place } from './analyze.ts';

export interface Thresholds {
  /** Минимум «на руки» за съёмку, бат */
  bangkok: number;
  pattaya: number;
  nearby: number;
}
export const DEFAULT_THRESHOLDS: Thresholds = { bangkok: 5000, pattaya: 3000, nearby: 4000 };

export type Verdict = 'good' | 'low' | 'suspicious' | 'unknown';
export type CastStatus = 'new' | 'shown' | 'declined';

export interface Casting {
  id: number; at: number; from: number; text?: string; photo?: string;
  facts?: CastingFacts; net?: number | null; verdict: Verdict; reasons: string[]; status: CastStatus;
}

export interface CastingsDeps {
  bot: Bot<Context>;
  store: GuardStore;
  now: () => number;
  log: (...a: unknown[]) => void;
  canManage: (userId: number) => Promise<boolean>;
  /** Личка Алии с ботом */
  ownerChat: () => Promise<number | null>;
  /** Кому присылать карточки (TRUSTED_IDS, сейчас Ильдар). Пусто: тому, кто прислал */
  reviewers: number[];
  analyze?: Analyze;
  /** Скачать фото из Telegram в base64 (в тестах подменяется) */
  loadImage?: (fileId: string) => Promise<CastingInput['image'] | undefined>;
  thresholds?: Thresholds;
}

const DAY = 24 * 3600_000;
const TTL = 365 * DAY, MODE_TTL = 15 * 60_000;
const LIST_MAX = 200;

/** Похоже на объявление о съёмке */
export const CASTING_RE = /(casting|кастинг|job\s*:|budget\s*:?|shoot(ing)?\b|съ[её]мк|\btvc\b|comp\s?card|композитк|fitting|extras?\b|массовк|model(s|ing)?\s+(wanted|needed|agency)|talent)/i;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const thb = (n: number) => `${Math.round(n).toLocaleString('ru-RU').replace(/ /g, ' ')} ฿`;

const PLACE_TITLES: Record<Place, string> = {
  pattaya: 'Паттайя', bangkok: 'Бангкок', nearby: 'рядом с Паттайей', far: 'далеко (Пхукет, Хуахин…)', abroad: 'за границей', unknown: 'место не указано',
};
export const VERDICT_TITLES: Record<Verdict, string> = {
  good: '✅ Выгодно', low: '➖ Не выгодно', suspicious: '⚠️ Подозрительно', unknown: '❔ Не хватает данных',
};
const STATUS_TITLES: Record<CastStatus, string> = { new: 'ждёт решения', shown: 'показано Алие', declined: 'отказ' };

/** Гонорар «на руки»: минус процент агента и налог, плюс права, если они платятся отдельно */
export function netThb(f: Pick<CastingFacts, 'budgetThb' | 'inHand' | 'usageThb' | 'agencyFeePct' | 'taxPct'>): number | null {
  if (f.budgetThb == null) return null;
  const k = (f.agencyFeePct ?? 0) + (f.taxPct ?? 0);
  const total = f.budgetThb + (f.usageThb ?? 0);
  return f.inHand ? total : Math.round(total * (1 - k / 100));
}

/** Решение по правилам из документа «Съёмки для Алии» */
export function judge(f: CastingFacts, t: Thresholds = DEFAULT_THRESHOLDS): { net: number | null; verdict: Verdict; reasons: string[] } {
  const net = netThb(f);
  const reasons: string[] = [];
  if (f.redFlags.length) return { net, verdict: 'suspicious', reasons: [...f.redFlags] };
  if (f.place === 'abroad') return { net, verdict: 'suspicious', reasons: ['работа за границей: только через проверенное агентство'] };
  if (net == null) return { net, verdict: 'unknown', reasons: ['гонорар не указан, спросить у агента'] };
  if (f.place === 'far') {
    if (f.travelPaid !== true) return { net, verdict: 'low', reasons: ['далеко, а дорога и проживание не оплачены'] };
    const ok = net >= t.bangkok;
    return { net, verdict: ok ? 'good' : 'low', reasons: [ok ? 'дорога оплачена, гонорар выше порога' : `меньше ${thb(t.bangkok)} на руки`] };
  }
  const min = f.place === 'pattaya' ? t.pattaya : f.place === 'nearby' ? t.nearby : t.bangkok;
  if (net >= min) reasons.push(`на руки ${thb(net)}, порог ${thb(min)}`);
  else reasons.push(`на руки ${thb(net)}, меньше порога ${thb(min)}`);
  if (f.place === 'unknown') reasons.push('место не указано, считаю как Бангкок');
  return { net, verdict: net >= min ? 'good' : 'low', reasons };
}

const BLANK = '\u0000';

function cardText(c: Casting): string {
  const f = c.facts;
  if (!f) {
    return `🎬 <b>Кастинг №${c.id}</b> — ${VERDICT_TITLES[c.verdict]}\n\n${esc(c.reasons.join('; '))}`
      + (c.text ? `\n\n<blockquote expandable>${esc(c.text.slice(0, 3000))}</blockquote>` : '');
  }
  const money: string[] = [];
  if (f.budgetThb != null) money.push(`бюджет ${thb(f.budgetThb)}${f.inHand ? ' на руки' : ''}`);
  if (f.usageThb) money.push(`права ${thb(f.usageThb)}`);
  if (f.agencyFeePct) money.push(`агент ${f.agencyFeePct}%`);
  if (f.taxPct) money.push(`налог ${f.taxPct}%`);
  const lines = [
    `🎬 <b>Кастинг №${c.id}: ${esc(f.title)}</b>`,
    `<b>${VERDICT_TITLES[c.verdict]}</b> — ${esc(c.reasons.join('; '))}`,
    BLANK,
    `📍 ${esc(PLACE_TITLES[f.place])}${f.location ? `, ${esc(f.location)}` : ''}`,
    f.dates && `📅 ${esc(f.dates)}`,
    `💰 ${money.length ? esc(money.join(', ')) : 'гонорар не указан'}${c.net != null ? ` → <b>на руки ${thb(c.net)}</b>` : ''}`,
    f.usage && `📄 Права: ${esc(f.usage)}`,
    f.place === 'far' && `🚗 Дорога и жильё: ${f.travelPaid === true ? 'оплачены' : f.travelPaid === false ? 'не оплачены' : 'не сказано'}`,
    (f.agent || f.agency) && `👤 ${esc([f.agent, f.agency].filter(Boolean).join(', '))}`,
    BLANK,
    esc(f.summary),
  ].filter((l): l is string => !!l).map(l => (l === BLANK ? '' : l));
  if (c.text) lines.push('', `<blockquote expandable>${esc(c.text.slice(0, 2500))}</blockquote>`);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

function cardKb(c: Casting) {
  const kb = new InlineKeyboard();
  if (c.status === 'new') kb.text('👍 Показать Алие', `cast:show:${c.id}`).text('👎 Отказ', `cast:no:${c.id}`);
  else kb.text(c.status === 'shown' ? '👍 Показано Алие' : '👎 Отказ', 'cast:noop');
  return kb;
}

/** Фото из Telegram в base64 для Claude (работает и в Node, и в Cloudflare Workers) */
export function telegramImageLoader(bot: Bot<Context>, token: string, fetchImpl: typeof fetch = fetch) {
  return async (fileId: string): Promise<CastingInput['image'] | undefined> => {
    const file = await bot.api.getFile(fileId);
    if (!file.file_path) return undefined;
    const res = await fetchImpl(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
    if (!res.ok) return undefined;
    const bytes = new Uint8Array(await res.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const ext = file.file_path.split('.').pop()?.toLowerCase();
    return { data: btoa(bin), mediaType: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg' };
  };
}

export function registerCastings(d: CastingsDeps) {
  const { bot, store, now, log } = d;
  const t = d.thresholds ?? DEFAULT_THRESHOLDS;
  const priv = bot.chatType('private');

  const get = (id: number) => store.get<Casting>(`cast:${id}`, now());
  const save = (c: Casting) => store.set(`cast:${c.id}`, c, now() + TTL);
  const ids = async () => (await store.get<number[]>('cast:list', now())) ?? [];
  const inMode = async (uid: number) => !!(await store.get(`cast:mode:${uid}`, now()));

  const HELP = '🎬 <b>Съёмки для Алии</b>\n\n'
    + 'Перешлите мне кастинг из Line, Facebook или Instagram: текстом, ссылкой с текстом или скриншотом. '
    + 'Я посчитаю гонорар «на руки», проверю красные флаги и пришлю Ильдару карточку с решением.\n\n'
    + `Пороги «выгодно» на руки: Бангкок от ${thb(t.bangkok)}, Паттайя от ${thb(t.pattaya)}, рядом с Паттайей от ${thb(t.nearby)}. `
    + 'Пхукет и другие дальние места только если оплачены дорога и проживание.\n\n'
    + 'Следующие 15 минут всё, что пришлёте, я считаю кастингами. Список: /castings';

  priv.command('casting', async (ctx, next) => {
    if (!await d.canManage(ctx.from.id)) return next();
    await store.set(`cast:mode:${ctx.from.id}`, 1, now() + MODE_TTL);
    await ctx.reply(HELP, { parse_mode: 'HTML' });
  });

  priv.command('castings', async (ctx, next) => {
    if (!await d.canManage(ctx.from.id)) return next();
    const list = (await Promise.all((await ids()).slice(-15).reverse().map(get))).filter((c): c is Casting => !!c);
    if (!list.length) return ctx.reply('Кастингов пока нет. Перешлите мне объявление или нажмите /casting.');
    const lines = list.map(c => `№${c.id} ${VERDICT_TITLES[c.verdict]} · ${esc(c.facts?.title ?? 'без разбора')}`
      + `${c.net != null ? ` · ${thb(c.net)}` : ''} · ${STATUS_TITLES[c.status]}`);
    const agents = (await store.get<Record<string, number>>('cast:agents', now())) ?? {};
    const top = Object.entries(agents).sort((a, b) => b[1] - a[1]).slice(0, 8);
    const tail = top.length ? `\n\n<b>Кто присылает:</b>\n${top.map(([n, k]) => `${esc(n)} — ${k}`).join('\n')}` : '';
    return ctx.reply(`<b>Последние кастинги</b>\n\n${lines.join('\n')}${tail}`, { parse_mode: 'HTML' });
  });

  async function intake(ctx: Context, input: { text?: string; photo?: string }) {
    const from = ctx.from!.id;
    const id = ((await store.get<number>('cast:seq', now())) ?? 0) + 1;
    await store.set('cast:seq', id, now() + 10 * TTL);
    const c: Casting = { id, at: now(), from, text: input.text, photo: input.photo, verdict: 'unknown', reasons: [], status: 'new' };
    await ctx.reply(`🎬 Кастинг №${id} принят, разбираю…`);

    if (!d.analyze) {
      c.reasons = ['разбор выключен: нет ключа Claude (ANTHROPIC_API_KEY)'];
    } else {
      try {
        const image = input.photo && d.loadImage ? await d.loadImage(input.photo) : undefined;
        const facts = await d.analyze({ text: input.text, image });
        if (facts) {
          c.facts = facts;
          Object.assign(c, judge(facts, t));
        } else c.reasons = ['не получилось разобрать, посмотрите сами'];
      } catch (err) {
        log('Ошибка разбора кастинга', (err as Error).message);
        c.reasons = ['ошибка разбора, посмотрите сами'];
      }
    }
    await save(c);
    await store.set('cast:list', [...await ids(), id].slice(-LIST_MAX), now() + TTL);
    const who = (c.facts?.agency || c.facts?.agent || '').trim();
    if (who) {
      const agents = (await store.get<Record<string, number>>('cast:agents', now())) ?? {};
      agents[who] = (agents[who] ?? 0) + 1;
      await store.set('cast:agents', agents, now() + TTL);
    }

    const targets = d.reviewers.length ? d.reviewers : [from];
    for (const chat of targets) {
      try {
        if (c.photo) await bot.api.sendPhoto(chat, c.photo, { caption: `Кастинг №${id}, скриншот` });
        await bot.api.sendMessage(chat, cardText(c), { parse_mode: 'HTML', reply_markup: cardKb(c), link_preview_options: { is_disabled: true } });
      } catch (err) {
        log('Не удалось отправить карточку кастинга', chat, (err as Error).message);
      }
    }
    if (!targets.includes(from)) await ctx.reply(`Готово: ${VERDICT_TITLES[c.verdict]}. Карточка ушла Ильдару.`);
  }

  // Скриншот: в режиме /casting или с подписью, похожей на кастинг
  priv.on('message:photo', async (ctx, next) => {
    if (!await d.canManage(ctx.from.id)) return next();
    const caption = ctx.msg.caption?.trim() ?? '';
    if (!await inMode(ctx.from.id) && !CASTING_RE.test(caption)) return next();
    await intake(ctx, { text: caption || undefined, photo: ctx.msg.photo.at(-1)!.file_id });
  });

  // Текст: в режиме /casting или если похоже на объявление (и бот не ждёт от Алии суммы или трека заказа)
  priv.on('message:text', async (ctx, next) => {
    const text = ctx.msg.text.trim();
    if (text.startsWith('/') || !await d.canManage(ctx.from.id)) return next();
    if (await store.get(`ord:await:${ctx.chat.id}`, now())) return next();
    if (!await inMode(ctx.from.id) && !(text.length >= 40 && CASTING_RE.test(text))) return next();
    await intake(ctx, { text });
  });

  bot.callbackQuery('cast:noop', ctx => ctx.answerCallbackQuery());

  bot.callbackQuery(/^cast:(show|no):(\d+)$/, async ctx => {
    if (!await d.canManage(ctx.from.id)) return ctx.answerCallbackQuery();
    const c = await get(Number(ctx.match[2]));
    if (!c) return ctx.answerCallbackQuery({ text: 'Кастинг не найден' });
    if (c.status !== 'new') return ctx.answerCallbackQuery({ text: 'Уже решено' });
    if (ctx.match[1] === 'show') {
      const owner = await d.ownerChat();
      if (!owner) return ctx.answerCallbackQuery({ text: 'Алия ещё не подключила бота, перешлите ей сами', show_alert: true });
      const f = c.facts;
      const head = `🎬 <b>Предложение о съёмке${f ? `: ${esc(f.title)}` : ''}</b>\n\nИльдар посмотрел и советует рассмотреть.`;
      const body = f ? [
        `📍 ${esc(PLACE_TITLES[f.place])}${f.location ? `, ${esc(f.location)}` : ''}`,
        f.dates && `📅 ${esc(f.dates)}`,
        c.net != null && `💰 На руки около ${thb(c.net)}`,
        (f.agent || f.agency) && `👤 ${esc([f.agent, f.agency].filter(Boolean).join(', '))}`,
      ].filter(Boolean).join('\n') : '';
      if (c.photo) await bot.api.sendPhoto(owner, c.photo).catch(() => {});
      await bot.api.sendMessage(owner, [head, body, c.text && `<blockquote expandable>${esc(c.text.slice(0, 2500))}</blockquote>`].filter(Boolean).join('\n\n'),
        { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
      c.status = 'shown';
    } else c.status = 'declined';
    await save(c);
    await ctx.editMessageReplyMarkup({ reply_markup: cardKb(c) }).catch(() => {});
    return ctx.answerCallbackQuery({ text: c.status === 'shown' ? 'Отправлено Алие' : 'Отказ записан' });
  });
}
