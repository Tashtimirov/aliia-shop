// Обучение на правках Алии. Когда она правит черновик или жмёт «Отвечу сама» и пишет клиенту своими
// словами, бот запоминает пару «черновик → её ответ». Раз в неделю Claude смотрит на эти пары и
// предлагает короткие дополнения к базе ответов. В базу попадает только то, что Алия одобрила кнопкой.
import Anthropic from '@anthropic-ai/sdk';
import type { GuardStore } from '../store.ts';
import { DEFAULT_MODEL } from './brain.ts';
import { KNOWLEDGE } from './knowledge.ts';

export interface Edit {
  /** Вопрос клиента */
  q: string;
  /** Что предложил помощник */
  draft: string;
  /** Что на самом деле ответила Алия */
  final: string;
  at: number;
}

/** Предлагает дополнения к базе по правкам Алии (в тестах подменяется) */
export type Suggest = (edits: Edit[], lessons: string[]) => Promise<string[]>;

const DAY = 24 * 3600_000;
const FOREVER = 100 * 365 * DAY;
const EDITS_MAX = 60;
export const LESSONS_MAX = 40;
const EXAMPLES_MAX = 20;
/** Пара «вопрос клиента → как на самом деле ответила Алия» */
export interface Example { q: string; a: string }
const STATS_MAX = 30;
export type Outcome = 'sent' | 'edited' | 'skipped';

const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();

export function createLearning(store: GuardStore, now: () => number) {
  return {
    /** Запомнить правку. Одинаковый с черновиком ответ правкой не считается */
    async logEdit(e: Omit<Edit, 'at'>) {
      if (!e.final.trim() || same(e.draft, e.final)) return;
      const list = (await store.get<Edit[]>('as:edits', now())) ?? [];
      list.push({ q: e.q.slice(0, 600), draft: e.draft.slice(0, 1000), final: e.final.slice(0, 1000), at: now() });
      await store.set('as:edits', list.slice(-EDITS_MAX), now() + 30 * DAY);
      // Примеры «вопрос → как ответила Алия» помощник видит сразу, не дожидаясь недельного разбора
      const ex = (await store.get<Example[]>('as:examples', now())) ?? [];
      ex.push({ q: e.q.slice(0, 300), a: e.final.slice(0, 400) });
      await store.set('as:examples', ex.slice(-EXAMPLES_MAX), now() + 90 * DAY);
    },
    /** Добавить готовые пары «вопрос → ответ Алии» (например, из переписок с момента запуска) как образцы */
    async addExamples(pairs: Example[]) {
      const ex = (await store.get<Example[]>('as:examples', now())) ?? [];
      await store.set('as:examples', [...pairs, ...ex].slice(-EXAMPLES_MAX), now() + 90 * DAY);
    },
    async examples() { return (await store.get<Example[]>('as:examples', now())) ?? []; },
    async edits() { return (await store.get<Edit[]>('as:edits', now())) ?? []; },
    async clearEdits() { await store.del('as:edits'); },

    /** Что Алия сделала с черновиком: отправила как есть, поправила или ответила сама. Последние 30 */
    async recordOutcome(o: Outcome) {
      const list = (await store.get<Outcome[]>('as:stats', now())) ?? [];
      list.push(o);
      await store.set('as:stats', list.slice(-STATS_MAX), now() + FOREVER);
    },
    async stats() {
      const list = (await store.get<Outcome[]>('as:stats', now())) ?? [];
      const sent = list.filter(o => o === 'sent').length;
      return { total: list.length, sent, share: list.length ? sent / list.length : 0 };
    },

    async lessons() { return (await store.get<string[]>('as:lessons', now())) ?? []; },
    async addLessons(items: string[]) {
      const list = (await store.get<string[]>('as:lessons', now())) ?? [];
      for (const it of items) if (it.trim() && !list.some(l => same(l, it))) list.push(it.trim());
      await store.set('as:lessons', list.slice(-LESSONS_MAX), now() + FOREVER);
    },
    async removeLesson(i: number) {
      const list = (await store.get<string[]>('as:lessons', now())) ?? [];
      list.splice(i, 1);
      await store.set('as:lessons', list, now() + FOREVER);
    },
  };
}
export type Learning = ReturnType<typeof createLearning>;

const SYSTEM = `Ты помогаешь Алии, байеру из Таиланда, улучшать базу ответов её помощника в личных сообщениях. Помощник предлагает ответ клиенту, а Алия иногда переписывает его по-своему. Тебе дают пары: вопрос клиента, черновик помощника и то, что Алия ответила на самом деле.

Найди в правках Алии то, что стоит запомнить на будущее, и сформулируй это как короткие пункты для базы ответов (по одному факту или правилу на пункт, 1–2 предложения, от первого лица Алии, как в базе). Например: новое условие, уточнённая цена доставки, фраза, которой она всегда отвечает на такой вопрос, или то, чего помощнику говорить не надо.

Правила:
- Только общие правила и факты, полезные для других клиентов. Никаких имён, телефонов, адресов, номеров заказов, треков, реквизитов и деталей конкретного заказа.
- Цены конкретных вещей и разовые договорённости не нужны.
- Не повторяй то, что уже есть в базе или в принятых дополнениях, если правка этому не противоречит. Если противоречит, сформулируй новый пункт так, чтобы было ясно, что теперь верно именно он.
- Если правки чисто стилистические, разовые или из них нельзя сделать общий вывод, верни пустой список.
- Не больше 5 пунктов.`;

const SCHEMA = {
  type: 'object',
  properties: { items: { type: 'array', items: { type: 'string' } } },
  required: ['items'],
  additionalProperties: false,
} as const;

export function claudeLessons(opts: { apiKey: string; model?: string; client?: Anthropic }): Suggest {
  const client = opts.client ?? new Anthropic({ apiKey: opts.apiKey });
  return async (edits, lessons) => {
    if (!edits.length) return [];
    const pairs = edits.map((e, i) => `${i + 1}. Клиент: «${e.q}»\n${e.draft ? `Черновик помощника: «${e.draft}»\n` : ''}Ответила Алия: «${e.final}»`).join('\n\n');
    const response = await client.beta.messages.create({
      model: opts.model || DEFAULT_MODEL,
      max_tokens: 8000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: `Текущая база ответов:\n${KNOWLEDGE}\n\nУже принятые дополнения:\n${lessons.map(l => '- ' + l).join('\n') || '(нет)'}\n\nПравки Алии и её ответы клиентам (где нет черновика, это просто её ответ):\n\n${pairs}` }],
    });
    if (response.stop_reason === 'refusal') return [];
    const text = response.content.find(b => b.type === 'text');
    if (!text || text.type !== 'text') return [];
    try {
      const items = (JSON.parse(text.text) as { items?: unknown }).items;
      return Array.isArray(items) ? items.filter((s): s is string => typeof s === 'string' && !!s.trim()).map(s => s.trim()).slice(0, 5) : [];
    } catch {
      return [];
    }
  };
}
