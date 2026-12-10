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
  | { kind: 'skip'; why: 'off' | 'paused' | 'empty' | 'error' }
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

  return {
    getMode,
    setMode,
    isPaused,
    pause,
    async resume(chat: string) { await store.del(pKey(chat)); },

    /** Сообщение клиента: что делать */
    async onClientMessage(chat: string, text: string, clientName?: string): Promise<Outcome> {
      const mode = await getMode();
      const clean = text.trim();
      if (!clean) return { kind: 'skip', why: 'empty' };
      const turns = await remember(chat, { role: 'client', text: clean.slice(0, 2000) });
      if (mode === 'off') return { kind: 'skip', why: 'off' };
      if (await isPaused(chat)) return { kind: 'skip', why: 'paused' };
      let d: Decision;
      try {
        d = await deps.think(turns, clientName);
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

export type Assistant = ReturnType<typeof createAssistant>;
