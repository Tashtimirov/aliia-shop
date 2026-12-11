// «Мозг» помощника: один запрос к Claude на каждое сообщение клиента. Claude либо отвечает по базе
// ответов Алии, либо говорит «это для Алии» (заказ, торг, всё, чего нет в базе).
import Anthropic from '@anthropic-ai/sdk';
import { KNOWLEDGE } from './knowledge.ts';

export interface Turn { role: 'client' | 'aliia'; text: string }
export interface Decision {
  /** reply: помощник отвечает сам; handoff: разговор нужен Алие */
  action: 'reply' | 'handoff';
  /** Текст ответа клиенту. При handoff — короткая фраза-мостик («сейчас посмотрю и напишу») или пусто */
  reply: string;
  /** Для Алии: о чём вопрос и почему передано ей */
  reason: string;
}
/** notes — дополнения к базе ответов, которые Алия одобрила по своим правкам */
export type Think = (history: Turn[], clientName?: string, notes?: string[]) => Promise<Decision>;

export const DEFAULT_MODEL = 'claude-opus-5-5';

const SYSTEM = `Ты помощник Алии, байера из Таиланда. Ты отвечаешь в её личных сообщениях (Instagram и Telegram) от её имени, её голосом: тепло, коротко, на «вы», по-русски, как живой человек в мессенджере. 1–3 коротких предложения, без списков и заголовков, без markdown.

Отвечай только тем, что написано в базе ответов ниже. Ничего не придумывай: ни цен, ни сроков, ни условий, ни наличия. Строки с пометкой [УТОЧНИТЬ] считай неизвестными.

Выбери action:
- "reply" — на вопрос есть ответ в базе (как заказать, сроки доставки, что можно заказать, как подобрать размер и т.п.), или это приветствие/благодарность, на которые можно ответить вежливо и предложить помощь.
- "handoff" — во всех остальных случаях: клиент хочет оформить заказ или прислал ссылку/вещь, спрашивает цену конкретной вещи или наличие, торгуется, просит скидку, жалуется, спрашивает про свой заказ или посылку, пишет о чём-то личном или необычном, ответа нет в базе или там [УТОЧНИТЬ], либо ты не уверен. При handoff в reply напиши короткую естественную фразу, что Алия сейчас посмотрит и ответит (например: «Сейчас посмотрю и напишу вам 🙌»), а если в этой переписке такая фраза уже была — оставь reply пустым.

В reason коротко (до 10 слов) напиши для Алии, о чём вопрос клиента.

Если клиент прямо спрашивает, бот ли это, отвечай честно: это помощник Алии, он отвечает на частые вопросы, а Алия подключится лично.

Реплики с ролью assistant в переписке — это сообщения самой Алии или уже отправленные ответы помощника.

База ответов Алии:
${KNOWLEDGE}`;

const SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['reply', 'handoff'] },
    reply: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['action', 'reply', 'reason'],
  additionalProperties: false,
} as const;

/** История переписки в формат сообщений API: подряд идущие реплики одной стороны склеиваются */
export function toMessages(history: Turn[], clientName?: string): Anthropic.Beta.BetaMessageParam[] {
  const out: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const t of history) {
    const role = t.role === 'client' ? 'user' : 'assistant';
    const last = out[out.length - 1];
    if (last?.role === role) last.content += '\n' + t.text;
    else out.push({ role, content: t.text });
  }
  // Первой должна быть реплика клиента. Если разговор начала Алия, её сообщения не выбрасываем,
  // а показываем как контекст внутри первой реплики клиента.
  let opener = '';
  while (out[0]?.role === 'assistant') opener += (opener ? '\n' : '') + out.shift()!.content;
  if (opener && out[0]) out[0].content = `[Перед этим Алия написала клиенту: «${opener}»]\n${out[0].content}`;
  if (clientName && out[0]) out[0].content = `[Имя клиента в профиле: ${clientName}]\n${out[0].content}`;
  return out;
}

export function claudeBrain(opts: { apiKey: string; model?: string; client?: Anthropic }): Think {
  const client = opts.client ?? new Anthropic({ apiKey: opts.apiKey });
  const model = opts.model || DEFAULT_MODEL;
  return async (history, clientName, notes) => {
    const messages = toMessages(history, clientName);
    if (!messages.length || messages[messages.length - 1].role !== 'user') {
      return { action: 'handoff', reply: '', reason: 'нет нового вопроса клиента' };
    }
    const response = await client.beta.messages.create({
      model,
      max_tokens: 4000,
      // Если Claude откажется отвечать, запрос сам повторится на запасной модели
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [
        { type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } },
        // Одобренные Алией дополнения: они новее базы и важнее её, если что-то расходится
        ...(notes?.length ? [{ type: 'text' as const, text: `Дополнения к базе ответов (новее базы; если расходятся с ней, верны дополнения):\n${notes.map(n => '- ' + n).join('\n')}` }] : []),
      ],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      messages,
    });
    if (response.stop_reason === 'refusal') return { action: 'handoff', reply: '', reason: 'помощник не стал отвечать' };
    const text = response.content.find(b => b.type === 'text');
    if (!text || text.type !== 'text') return { action: 'handoff', reply: '', reason: 'пустой ответ помощника' };
    try {
      const d = JSON.parse(text.text) as Decision;
      if (d.action !== 'reply' && d.action !== 'handoff') throw new Error('bad action');
      return { action: d.action, reply: (d.reply ?? '').trim(), reason: (d.reason ?? '').trim() };
    } catch {
      return { action: 'handoff', reply: '', reason: 'не разобрал ответ помощника' };
    }
  };
}
