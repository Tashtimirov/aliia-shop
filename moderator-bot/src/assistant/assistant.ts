// Помощник для лички Алии, не привязанный к мессенджеру: помнит переписку, молчит, когда Алия
// общается сама, и решает, ответить или передать разговор ей. Telegram подключён в bot.ts,
// Instagram подключается тем же способом (ключ чата вида ig:<id>).
import type { GuardStore } from '../store.ts';
import type { Decision, Think, Turn } from './brain.ts';

export type Mode = 'off' | 'draft' | 'auto';
export const MODES: Mode[] = ['off', 'draft', 'auto'];
export const MODE_TITLES: Record<Mode, string> = {
  off: '⏸ Выключен',
  draft: '✍️ Черновики: предлагаю ответ, вы отправляете кнопкой',
  auto: '🤖 Сам отвечает на частые вопросы',
};

const HOUR = 3600_000;
const HISTORY_TTL = 24 * HOUR; // переписка старше суток забывается
const HISTORY_MAX = 20;
const FOREVER = 100 * 365 * 24 * HOUR;

export interface AssistantDeps {
  store: GuardStore;
  think: Think;
  now: () => number;
  defaultMode: Mode;
  /** Сколько часов помощник молчит в чате после личного ответа Алии или передачи ей */
  pauseHours: number;
  log?: (...args: unknown[]) => void;
}

export type Outcome =
  | { kind: 'skip'; why: 'off' | 'paused' | 'empty' | 'reaction' | 'error' }
  | { kind: 'reply'; text: string; reason: string }
  | { kind: 'handoff'; text: string; reason: string };

export function createAssistant(deps: AssistantDeps) {
  const { store, now } = deps;
  const log = deps.log ?? console.log;
  const hKey = (chat: string) => `as:h:${chat}`;
  const pKey = (chat: string) => `as:p:${chat}`;

  async function getMode(): Promise<Mode> {
    return (await store.get<Mode>('as:mode', now())) ?? deps.defaultMode;
  }
  async function setMode(mode: Mode) {
    await store.set('as:mode', mode, now() + FOREVER);
  }

  async function history(chat: string) {
    return (await store.get<Turn[]>(hKey(chat), now())) ?? [];
  }
  async function remember(chat: string, turn: Turn) {
    const list = [...await history(chat), turn].slice(-HISTORY_MAX);
    await store.set(hKey(chat), list, now() + HISTORY_TTL);
    return list;
  }
  async function pause(chat: string, hours = deps.pauseHours) {
    await store.set(pKey(chat), 1, now() + hours * HOUR);
  }
  const isPaused = async (chat: string) => !!(await store.get(pKey(chat), now()));

  async function learned() {
    return {
      notes: (await store.get<string[]>('as:lessons', now())) ?? [],
      examples: (await store.get<{ q: string; a: string }[]>('as:examples', now())) ?? [],
    };
  }

  return {
    getMode,
    setMode,
    isPaused,
    pause,
    async resume(chat: string) { await store.del(pKey(chat)); },

    /**
     * Сообщение клиента: что делать.
     * context — переписка из самого мессенджера (старые первыми, текущее сообщение последним),
     * если её удалось получить: она точнее, чем то, что помощник успел запомнить сам.
     */
    async onClientMessage(chat: string, text: string, clientName?: string, context?: Turn[]): Promise<Outcome> {
      const mode = await getMode();
      const clean = text.trim();
      if (!clean) return { kind: 'skip', why: 'empty' };
      let turns: Turn[];
      if (context?.length) {
        turns = context.map(t => ({ role: t.role, text: t.text.slice(0, 2000) })).slice(-HISTORY_MAX);
        const last = turns[turns.length - 1];
        if (!(last?.role === 'client' && last.text === clean.slice(0, 2000))) turns = [...turns, { role: 'client' as const, text: clean.slice(0, 2000) }].slice(-HISTORY_MAX);
        await store.set(hKey(chat), turns, now() + HISTORY_TTL);
      } else {
        turns = await remember(chat, { role: 'client', text: clean.slice(0, 2000) });
      }
      if (mode === 'off') return { kind: 'skip', why: 'off' };
      if (await isPaused(chat)) return { kind: 'skip', why: 'paused' };
      // Смайлик, стикер-эмодзи или «+» без слов — это реакция, а не вопрос: отвечать нечего
      if (isReaction(clean)) return { kind: 'skip', why: 'reaction' };
      let d: Decision;
      try {
        d = await deps.think(turns, clientName, await learned());
      } catch (err) {
        log('Помощник: ошибка Claude', (err as Error).message);
        return { kind: 'skip', why: 'error' };
      }
      if (d.action === 'handoff') {
        await pause(chat);
        return { kind: 'handoff', text: d.reply, reason: d.reason };
      }
      if (!d.reply) return { kind: 'skip', why: 'empty' };
      return { kind: 'reply', text: d.reply, reason: d.reason };
    },

    /**
     * Комментарий под постом. Отдельно от лички: без истории, своё правило «цены и заказы — в директ».
     * Ответ на комментарий всегда только черновиком, даже в режиме «сам отвечает» (это решает bot.ts).
     */
    async onComment(text: string, username?: string, caption?: string): Promise<Outcome> {
      if (await getMode() === 'off') return { kind: 'skip', why: 'off' };
      const clean = text.trim();
      if (!clean) return { kind: 'skip', why: 'empty' };
      if (isReaction(clean)) return { kind: 'skip', why: 'reaction' };
      const turns: Turn[] = [];
      if (caption?.trim()) turns.push({ role: 'aliia', text: `Подпись поста: ${caption.trim().slice(0, 1000)}` });
      turns.push({ role: 'client', text: clean.slice(0, 1000) });
      try {
        const d = await deps.think(turns, username, await learned(), 'comment');
        if (d.action === 'handoff' || !d.reply) return { kind: 'handoff', text: '', reason: d.reason };
        return { kind: 'reply', text: d.reply, reason: d.reason };
      } catch (err) {
        log('Помощник: ошибка Claude (комментарий)', (err as Error).message);
        return { kind: 'skip', why: 'error' };
      }
    },

    /** Алия написала в чат сама: запомнить и не мешать ей */
    async onOwnerMessage(chat: string, text: string) {
      if (text.trim()) await remember(chat, { role: 'aliia', text: text.trim().slice(0, 2000) });
      await pause(chat);
    },

    /** Ответ помощника ушёл клиенту (сам или после кнопки Алии) */
    async onSent(chat: string, text: string) {
      await remember(chat, { role: 'aliia', text });
    },
  };
}

/** Сообщение без букв и цифр: только эмодзи, знаки, «)))» и т.п. */
export function isReaction(text: string): boolean {
  return !/[\p{L}\p{N}]/u.test(text);
}

export type Assistant = ReturnType<typeof createAssistant>;
