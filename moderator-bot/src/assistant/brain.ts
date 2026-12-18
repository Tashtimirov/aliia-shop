// «Мозг» помощника: один запрос к Claude на каждое сообщение клиента. Claude либо отвечает по базе
// ответов Алии, либо говорит «это для Алии» (заказ, торг, всё, чего нет в базе).
import Anthropic from '@anthropic-ai/sdk';
import { EXAMPLES } from './examples.ts';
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
/**
 * learned.notes — дополнения к базе, которые Алия одобрила; learned.examples — её недавние правки черновиков
 * (вопрос клиента и как она ответила на самом деле), помощник подражает им сразу.
 */
export interface Learned { notes?: string[]; examples?: { q: string; a: string }[] }
/** where: 'comment' — публичный комментарий под постом (в history один комментарий и, возможно, подпись поста) */
export type Think = (history: Turn[], clientName?: string, learned?: Learned, where?: 'dm' | 'comment') => Promise<Decision>;

const COMMENT_RULES = `Сейчас это не личка, а публичный комментарий под постом Алии в Instagram: ответ увидят все. Правила для комментариев:
- Одно короткое предложение, тепло, можно с эмодзи. Без личных данных и без реквизитов.
- Цену, наличие, размеры конкретной вещи и заказ в комментариях не обсуждай: это handoff с пустым reply (Алия ответит в директ).
- На комплимент или благодарность ответь коротким «спасибо» в стиле Алии.
- Общие вопросы (как заказать, сроки и способ доставки) — коротко по базе и предложи написать в директ.
- Если комментарий непонятный, грубый, спам или не по теме — handoff с пустым reply.`;

export const DEFAULT_MODEL = 'claude-opus-5-5';

const SYSTEM = `Ты помощник Алии, байера из Таиланда. Ты отвечаешь в её личных сообщениях (Instagram и Telegram) от её имени, её голосом: тепло, коротко, на «вы», по-русски, как живой человек в мессенджере. 1–3 коротких предложения, без списков и заголовков, без markdown.

Отвечай только тем, что написано в базе ответов ниже. Ничего не придумывай: ни цен, ни сроков, ни условий, ни наличия. Строки с пометкой [УТОЧНИТЬ] считай неизвестными.

Выбери action:
- "reply" — на вопрос есть ответ в базе (как заказать, сроки доставки, что можно заказать, как подобрать размер и т.п.), или это приветствие/благодарность, на которые можно ответить вежливо и предложить помощь, или комплимент (на него только короткое «Спасибо ☺️» в стиле Алии, без ответных комплиментов и продолжения).
- "handoff" — во всех остальных случаях: клиент хочет оформить заказ или прислал ссылку/вещь, спрашивает цену конкретной вещи или наличие, торгуется, просит скидку, жалуется, спрашивает про свой заказ или посылку, пишет о чём-то личном или необычном, ответа нет в базе или там [УТОЧНИТЬ], либо ты не уверен. Флирт, попытки познакомиться, настойчивые личные сообщения — handoff с пустым reply: это бизнес-страница. При handoff в reply напиши короткую естественную фразу, что Алия сейчас посмотрит и ответит (например: «Сейчас посмотрю и напишу вам 🙌»), а если в этой переписке такая фраза уже была — оставь reply пустым.

В reason коротко (до 10 слов) напиши для Алии, о чём вопрос клиента.

Если клиент прямо спрашивает, бот ли это, отвечай честно: это помощник Алии, он отвечает на частые вопросы, а Алия подключится лично.

Реплики с ролью assistant в переписке — это сообщения самой Алии или уже отправленные ответы помощника.

База ответов Алии:
${KNOWLEDGE}

Образцы того, как Алия сама отвечала клиентам (из её переписок). Подражай их тону, краткости и порядку мыслей. Факты бери только из базы ответов: если образец и база расходятся, верна база.
${EXAMPLES.map(e => `Клиент: «${e.q}»\nАлия: «${e.a}»`).join('\n\n')}`;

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
  return async (history, clientName, learned, where) => {
    const notes = learned?.notes;
    const examples = learned?.examples;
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
        ...(examples?.length ? [{ type: 'text' as const, text: `Как Алия недавно отвечала клиентам сама и как переписала черновики помощника (вопрос клиента → её ответ). Это образец: на похожие вопросы отвечай так же по смыслу и тону. Имена и детали конкретных клиентов не переноси:\n${examples.map(e => `- «${e.q}» → «${e.a}»`).join('\n')}` }] : []),
        ...(where === 'comment' ? [{ type: 'text' as const, text: COMMENT_RULES }] : []),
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
