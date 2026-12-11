import assert from 'node:assert/strict';
import { test } from 'node:test';
import type Anthropic from '@anthropic-ai/sdk';
import { claudeBrain, toMessages, type Decision, type Think, type Turn } from '../src/assistant/brain.ts';
import { biz } from './helpers.ts';

/** Фейковый «мозг»: на вопросы про доставку отвечает, остальное передаёт Алие */
function fakeThink() {
  const seen: Turn[][] = [];
  const think: Think = async history => {
    seen.push(history);
    const q = history.at(-1)!.text;
    if (/доставк/i.test(q)) return { action: 'reply', reply: 'Доставка 5–15 дней до двери 🙌', reason: 'сроки доставки' };
    return { action: 'handoff', reply: 'Сейчас посмотрю и напишу 🙌', reason: 'заказ' };
  };
  return { think, seen };
}

const sentAsAliia = (t: ReturnType<typeof biz>, re: RegExp) =>
  t.did('sendMessage', p => p.business_connection_id === t.CONN && p.chat_id === t.STRANGER && re.test(p.text));
const callbackData = (t: ReturnType<typeof biz>, prefix: string) => {
  const card = t.calls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1)!;
  return (card.payload.reply_markup.inline_keyboard.flat() as { callback_data: string }[]).find(b => b.callback_data.startsWith(prefix))!.callback_data;
};

test('помощник: черновик ответа Алие, отправка кнопкой от её имени', async () => {
  const f = fakeThink();
  const t = biz({ think: f.think, config: { assistantMode: 'draft' } });
  await t.connect({ can_delete_all_messages: true, can_reply: true });
  t.clear();

  await t.dm(t.STRANGER, 'Сколько идёт доставка в Москву?');
  assert.ok(t.did('sendMessage', p => p.chat_id === t.OWNER_CHAT && /Предлагаю ответить/.test(p.text) && /5–15 дней/.test(p.text)));
  assert.ok(!sentAsAliia(t, /./), 'в режиме черновиков сам не отправляет');

  await t.cb(t.STRANGER, callbackData(t, 'as:send:')); // кнопку жмёт Алия (кто именно — неважно, кнопка видна только ей)
  assert.ok(sentAsAliia(t, /5–15 дней/));

  // Сообщение, отправленное ботом от имени Алии, приходит эхом: оно не должно ставить помощника на паузу
  await t.dm(t.OWNER, 'Доставка 5–15 дней до двери 🙌', { sender_business_bot: { id: 1, is_bot: true, first_name: 'b' } });
  t.clear();
  await t.dm(t.STRANGER, 'А доставка в Казань так же?');
  assert.ok(t.did('sendMessage', p => /Предлагаю ответить/.test(p.text)));
  assert.deepEqual(f.seen.at(-1)!.map(x => x.role), ['client', 'aliia', 'client'], 'помнит переписку');
});

test('помощник: «отвечу сама» убирает черновик', async () => {
  const t = biz({ think: fakeThink().think, config: { assistantMode: 'draft' } });
  await t.connect({ can_reply: true });
  await t.dm(t.STRANGER, 'Сколько доставка?');
  await t.cb(t.OWNER, callbackData(t, 'as:skip:'));
  assert.ok(t.did('deleteMessage'));
  assert.ok(!sentAsAliia(t, /./));
});

test('помощник: заказ уходит Алие, и помощник замолкает в этом чате', async () => {
  const f = fakeThink();
  const t = biz({ think: f.think, config: { assistantMode: 'draft' } });
  await t.connect({ can_reply: true });
  t.clear();
  await t.dm(t.STRANGER, 'Хочу заказать вот эту кофту в M');
  const cards = t.calls.filter(c => c.method === 'sendMessage');
  assert.equal(cards.length, 1, 'одна карточка «для вас» с заготовками, без черновика');
  assert.match(cards[0].payload.text, /🙋/);
  assert.ok(!/Предлагаю ответить/.test(cards[0].payload.text));
  assert.ok(!sentAsAliia(t, /./));
  await t.dm(t.STRANGER, 'А доставка сколько?');
  assert.equal(f.seen.length, 1, 'после передачи Алие помощник молчит');
});

test('помощник: если Алия ответила сама, молчит 12 часов', async () => {
  const f = fakeThink();
  const t = biz({ think: f.think, config: { assistantMode: 'auto' } });
  await t.connect({ can_reply: true });
  await t.dm(t.OWNER, 'Привет! Сейчас всё расскажу');
  await t.dm(t.STRANGER, 'Сколько доставка?');
  assert.equal(f.seen.length, 0);
  await t.tick(13 * 3600_000);
  await t.dm(t.STRANGER, 'Сколько доставка?');
  assert.equal(f.seen.length, 1);
});

test('помощник: автоответ и вызов Алии', async () => {
  const t = biz({ think: fakeThink().think, config: { assistantMode: 'auto' } });
  await t.connect({ can_reply: true });
  t.clear();
  await t.dm(t.STRANGER, 'Сколько доставка?');
  assert.ok(sentAsAliia(t, /5–15 дней/));
  t.clear();
  await t.dm(t.STRANGER, 'Можно скидку?');
  assert.ok(sentAsAliia(t, /Сейчас посмотрю/));
  assert.ok(t.did('sendMessage', p => p.chat_id === t.OWNER_CHAT && /Нужны вы/.test(p.text) && /скидку/.test(p.text)));
});

test('помощник: без права «отвечать» в авто-режиме шлёт черновики', async () => {
  const t = biz({ think: fakeThink().think, config: { assistantMode: 'auto' } });
  await t.connect({ can_delete_all_messages: true });
  assert.match(t.lastText(), /Отвечать на сообщения/);
  t.clear();
  await t.dm(t.STRANGER, 'Сколько доставка?');
  assert.ok(!sentAsAliia(t, /./));
  assert.ok(t.did('sendMessage', p => /Предлагаю ответить/.test(p.text)));
});

test('помощник: режим меняет только Алия', async () => {
  const f = fakeThink();
  const t = biz({ think: f.think, config: { assistantMode: 'draft' } });
  await t.connect({ can_reply: true });
  await t.cb(t.STRANGER, 'as:mode:off');
  await t.dm(t.STRANGER, 'Сколько доставка?');
  assert.equal(f.seen.length, 1, 'чужой не выключил');
  await t.cb(t.OWNER, 'as:mode:off');
  await t.dm(400 + 1, 'Сколько доставка?');
  assert.equal(f.seen.length, 1, 'выключен');
});

test('помощник: без ключа Claude ничего не делает', async () => {
  const t = biz();
  await t.connect({ can_reply: true });
  t.clear();
  await t.dm(t.STRANGER, 'Сколько доставка?');
  assert.equal(t.calls.length, 0);
});

test('история в сообщения API', () => {
  const m = toMessages([
    { role: 'aliia', text: 'Здравствуйте!' },
    { role: 'client', text: 'Привет' },
    { role: 'client', text: 'Сколько доставка?' },
    { role: 'aliia', text: '5–15 дней' },
    { role: 'client', text: 'Спасибо' },
  ], 'Оля');
  assert.deepEqual(m.map(x => x.role), ['user', 'assistant', 'user']);
  // Разговор начала Алия: её сообщение не теряется, а идёт контекстом в первой реплике клиента
  assert.equal(m[0].content, '[Имя клиента в профиле: Оля]\n[Перед этим Алия написала клиенту: «Здравствуйте!»]\nПривет\nСколько доставка?');
});

test('claudeBrain: разбирает ответ, отказ и мусор передаёт Алие', async () => {
  const replies: any[] = [
    { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"action":"reply","reply":" Да! ","reason":"r"}' }] },
    { stop_reason: 'refusal', content: [] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'не json' }] },
  ];
  const requests: any[] = [];
  const client = { beta: { messages: { create: async (req: any) => { requests.push(req); return replies.shift(); } } } } as unknown as Anthropic;
  const think = claudeBrain({ apiKey: 'x', client });
  const h: Turn[] = [{ role: 'client', text: 'Как заказать?' }];
  assert.deepEqual(await think(h), { action: 'reply', reply: 'Да!', reason: 'r' } satisfies Decision);
  assert.equal((await think(h)).action, 'handoff');
  assert.equal((await think(h)).action, 'handoff');
  assert.equal(requests[0].model, 'claude-opus-5-5');
  assert.match(requests[0].system[0].text, /База ответов Алии/);
  assert.equal(requests[0].output_config.format.type, 'json_schema');
});

test('обучение: правки Алии раз в неделю превращаются в предложения для базы, добавляется только одобренное', async () => {
  const notes: (string[] | undefined)[] = [];
  const examples: any[] = [];
  const think: Think = async (history, _name, l) => {
    notes.push(l?.notes);
    examples.push(structuredClone(l?.examples));
    return { action: 'reply', reply: 'Доставка 5–15 дней до двери 🙌', reason: 'сроки' };
  };
  const got: { edits: any[]; lessons: string[] }[] = [];
  const suggest = async (edits: any[], lessons: string[]) => {
    got.push({ edits, lessons });
    return ['Доставка СДЭКом около 2 недель до пункта выдачи.', 'Москва получает раньше.'];
  };
  const t = biz({ think, suggest, config: { assistantMode: 'draft' } });
  await t.connect({ can_reply: true });
  await t.tick(0); // начало недели

  // 1) Алия правит черновик кнопкой «Править»
  await t.dm(t.STRANGER, 'Сколько идёт доставка?');
  await t.cb(t.OWNER, callbackData(t, 'as:edit:'));
  await t.pm(t.OWNER_CHAT, 'Около 2 недель до пункта СДЭК 🌷');
  // 2) «Отвечу сама» и ответ своими словами в самом чате
  await t.dm(t.STRANGER, 'А в Казань доставка?');
  await t.cb(t.OWNER, callbackData(t, 'as:skip:'));
  await t.dm(t.OWNER, 'В Казань тоже около 2 недель 🙂');

  // Правки сразу становятся образцом для следующих ответов, не дожидаясь недели
  // (в этом чате помощник на паузе после ответа Алии, поэтому вопрос из другого чата)
  await t.bot.handleUpdate({ update_id: 99_998, business_message: { business_connection_id: t.CONN, message_id: 8, date: 0,
    chat: { id: 778, type: 'private', first_name: 'n' }, from: { id: 778, is_bot: false, first_name: 'N' }, text: 'А в Сочи?' } } as any);
  assert.equal(examples.length, 3);
  assert.deepEqual(examples.at(-1), [
    { q: 'Сколько идёт доставка?', a: 'Около 2 недель до пункта СДЭК 🌷' },
    { q: 'А в Казань доставка?', a: 'В Казань тоже около 2 недель 🙂' },
  ]);

  await t.tick(24 * 3600_000);
  assert.equal(got.length, 0, 'раньше недели не предлагает');
  t.clear();
  await t.tick(7 * 24 * 3600_000 + 7 * 3600_000); // через неделю, днём по Бангкоку
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].edits.map(e => e.final), ['Около 2 недель до пункта СДЭК 🌷', 'В Казань тоже около 2 недель 🙂']);
  assert.equal(got[0].edits[0].q, 'Сколько идёт доставка?');
  const card = t.calls.find(c => c.method === 'sendMessage' && /предлагаю запомнить/.test(c.payload.text))!;
  assert.ok(card && card.payload.chat_id === t.OWNER_CHAT);

  await t.tick(60_000);
  assert.equal(got.length, 1, 'cron не повторяет');

  await t.cb(t.OWNER, (card.payload.reply_markup.inline_keyboard.flat() as any[]).find(b => b.callback_data.endsWith(':0')).callback_data);
  // помощник на паузе после ответа Алии, поэтому проверяем в новом чате
  await t.connect({ can_reply: true });
  await t.bot.handleUpdate({ update_id: 99_999, business_message: { business_connection_id: t.CONN, message_id: 9, date: 0,
    chat: { id: 777, type: 'private', first_name: 'n' }, from: { id: 777, is_bot: false, first_name: 'N' }, text: 'Сколько доставка?' } } as any);
  assert.deepEqual(notes.at(-1), ['Доставка СДЭКом около 2 недель до пункта выдачи.'], 'в базу попал только одобренный пункт');

  t.clear();
  await t.pm(t.OWNER_CHAT, '/lessons', { entities: [{ type: 'bot_command', offset: 0, length: 8 }] });
  assert.match(t.lastText(), /1\. Доставка СДЭКом/);
});

test('заготовки: кнопка отправляет текст клиенту, текст меняется в /templates, реквизиты только заданные', async () => {
  const t = biz({ think: fakeThink().think, config: { assistantMode: 'draft' } });
  await t.connect({ can_reply: true });
  await t.dm(t.STRANGER, 'Сколько доставка?');
  const kb = () => t.calls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1)!.payload.reply_markup.inline_keyboard.flat() as { text: string; callback_data: string }[];
  assert.ok(kb().some(b => b.text === '📋 Условия'));
  assert.ok(!kb().some(b => b.text === '💳 Реквизиты'), 'реквизитов по умолчанию нет');
  await t.cb(t.OWNER, kb().find(b => b.text === '📦 Данные')!.callback_data);
  assert.ok(sentAsAliia(t, /ФИО и номер телефона/));
  assert.ok(t.calls.some(c => c.method === 'sendMessage' && /Предлагаю ответить/.test(c.payload.text)), 'черновик остаётся');

  const cmd = (text: string) => t.pm(t.OWNER_CHAT, text, { entities: [{ type: 'bot_command', offset: 0, length: text.length }] });
  await cmd('/templates');
  await t.cb(t.OWNER, 'as:tple:pay');
  await t.pm(t.OWNER_CHAT, 'Перевод на карту 0000, Алия');
  assert.match(t.lastText(), /сохранена/);
  await t.dm(778, 'Сколько доставка?');
  const pay = kb().find(b => b.text === '💳 Реквизиты')!.callback_data;
  t.clear();
  await t.cb(t.OWNER, pay);
  assert.ok(t.did('sendMessage', p => p.business_connection_id === t.CONN && /карту 0000/.test(p.text)));
});

test('расчёт цены: клиент назвал цену в батах — в карточке рубли, клиенту только по кнопке', async () => {
  const t = biz({ think: fakeThink().think, config: { assistantMode: 'draft' } });
  await t.connect({ can_reply: true });
  t.clear();
  await t.dm(t.STRANGER, 'Сколько будет кофта за 1490 бат?');
  const card = t.calls.find(c => c.method === 'sendMessage' && c.payload.reply_markup)!;
  assert.match(card.payload.text, /1\s490 бат ≈ <b>5\.820₽<\/b> без доставки/);
  assert.ok(!sentAsAliia(t, /./));
  await t.cb(t.OWNER, callbackData(t, 'as:calc:'));
  assert.ok(sentAsAliia(t, /примерно 5\.820₽ без доставки/));

  await t.pm(t.OWNER_CHAT, '/calc 1490', { entities: [{ type: 'bot_command', offset: 0, length: 5 }] });
  assert.match(t.lastText(), /5\.820₽/);
});

test('таблицы размеров: Алия добавляет фото, на вопрос о размере кнопка отправляет таблицу клиенту', async () => {
  const t = biz({ think: fakeThink().think, config: { assistantMode: 'draft' } });
  await t.connect({ can_reply: true });
  await t.pm(t.OWNER_CHAT, '/sizes', { entities: [{ type: 'bot_command', offset: 0, length: 6 }] });
  await t.cb(t.OWNER, 'as:szadd');
  const photo = (caption: string, n: number) => t.bot.handleUpdate({ update_id: 70_000 + n, message: { message_id: 70_000 + n, date: 0,
    chat: { id: t.OWNER_CHAT, type: 'private', first_name: 'A' }, from: { id: t.OWNER, is_bot: false, first_name: 'A' },
    photo: [{ file_id: `chart${n}`, file_unique_id: `u${n}`, width: 9, height: 9 }], caption } } as any);
  await photo('Uniqlo брюки на флисе женские', 1);
  await photo('Пуховики Uniqlo', 2);
  assert.match(t.lastText(), /Сохранила таблицу «Пуховики Uniqlo»/);
  assert.ok(!t.calls.some(c => c.method === 'sendMessage' && /Ваш заказ/.test(c.payload.text ?? '')), 'фото не ушло в корзину заказа');

  t.clear();
  await t.dm(t.STRANGER, 'Какой размер брюк брать на рост 170?');
  const kb = t.calls.find(c => c.method === 'sendMessage' && c.payload.reply_markup)!.payload.reply_markup.inline_keyboard.flat() as any[];
  const sz = kb.filter(b => b.callback_data.startsWith('as:sz:'));
  assert.equal(sz[0].text, '📏 Uniqlo брюки на флисе женские', 'сначала подходящая по названию');
  await t.cb(t.OWNER, sz[0].callback_data);
  assert.ok(t.did('sendPhoto', p => p.business_connection_id === t.CONN && p.chat_id === t.STRANGER && p.photo === 'chart1'));

  t.clear();
  await t.dm(777, 'Сколько доставка?');
  const kb2 = t.calls.find(c => c.method === 'sendMessage' && c.payload.reply_markup)!.payload.reply_markup.inline_keyboard.flat() as any[];
  assert.ok(!kb2.some(b => b.callback_data.startsWith('as:sz:')), 'не к вопросу о размере — без таблиц');
});

test('«где посылка»: в карточке заказ клиента из CRM, трек уходит по кнопке', async () => {
  const t = biz({ think: fakeThink().think, config: { assistantMode: 'draft' } });
  await t.connect({ can_reply: true });
  await t.store.set('ord:seq', 2, 2e12);
  await t.store.set('ord:1', { id: 1, userId: t.STRANGER, name: 'A', items: [], status: 'shipped', track: '1234567890', createdAt: 1 }, 2e12);
  await t.store.set('ord:2', { id: 2, userId: 999, name: 'B', items: [], status: 'paid', createdAt: 2 }, 2e12);
  t.clear();
  await t.dm(t.STRANGER, 'Здравствуйте, где моя посылка?');
  const card = t.calls.find(c => c.method === 'sendMessage' && c.payload.reply_markup)!;
  assert.match(card.payload.text, /Заказ №1: 📦 отправлен, трек <code>1234567890<\/code>/);
  await t.cb(t.OWNER, callbackData(t, 'as:trk:'));
  assert.ok(sentAsAliia(t, /Трек-номер: 1234567890\nОтследить: https:\/\/www\.cdek\.ru\/ru\/tracking\?order_id=1234567890/));
});

test('автоответ: когда черновики уходят без правок, бот один раз предлагает включить его', async () => {
  const t = biz({ think: fakeThink().think, config: { assistantMode: 'draft' } });
  await t.connect({ can_reply: true });
  for (let i = 0; i < 20; i++) {
    await t.dm(t.STRANGER, `Сколько доставка? ${i}`);
    await t.cb(t.OWNER, callbackData(t, 'as:send:'));
  }
  const offers = t.calls.filter(c => c.method === 'sendMessage' && /Хотите, чтобы на такие/.test(c.payload.text));
  assert.equal(offers.length, 1);
  assert.match(offers[0].payload.text, /Из последних 20 черновиков вы отправили без правок 20/);
  await t.cb(t.OWNER, 'as:mode:auto');
  t.clear();
  await t.dm(t.STRANGER, 'Доставка в Казань?');
  assert.ok(sentAsAliia(t, /5–15 дней/), 'теперь отвечает сам');
});

test('автоответ: не больше 3 в час одному клиенту, дальше черновики', async () => {
  const t = biz({ think: fakeThink().think, config: { assistantMode: 'auto' } });
  await t.connect({ can_reply: true });
  t.clear();
  for (let i = 0; i < 4; i++) await t.dm(t.STRANGER, `Доставка? ${i}`);
  assert.equal(t.calls.filter(c => c.method === 'sendMessage' && c.payload.business_connection_id).length, 3);
  assert.ok(t.did('sendMessage', p => /Предлагаю ответить/.test(p.text)));
});
