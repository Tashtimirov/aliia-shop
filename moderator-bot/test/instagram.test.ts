import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import type { Think, Turn } from '../src/assistant/brain.ts';
import { clip, parseComments, parseWebhook, verifyChallenge, verifySignature, type InstagramConfig, type IgComment, type IgMessage } from '../src/instagram.ts';
import { biz } from './helpers.ts';

const IG: InstagramConfig = { accountId: '1784', token: 'tok', appSecret: 'sec', verifyToken: 'vt', apiBase: 'https://graph.test/v27.0' };
const CLIENT = '9001';

test('подпись вебхука', async () => {
  const body = '{"object":"instagram"}';
  const good = 'sha256=' + createHmac('sha256', 'sec').update(body).digest('hex');
  assert.ok(await verifySignature(body, good, 'sec'));
  assert.ok(!await verifySignature(body, good, 'other'));
  assert.ok(!await verifySignature(body + ' ', good, 'sec'));
  assert.ok(!await verifySignature(body, null, 'sec'));
});

test('проверка вебхука Meta (hub.challenge)', () => {
  const u = (q: string) => new URL('https://x/ig?' + q);
  assert.equal(verifyChallenge(u('hub.mode=subscribe&hub.verify_token=vt&hub.challenge=42'), 'vt'), '42');
  assert.equal(verifyChallenge(u('hub.mode=subscribe&hub.verify_token=no&hub.challenge=42'), 'vt'), null);
});

test('разбор вебхука', () => {
  const msgs = parseWebhook({ object: 'instagram', entry: [{ id: '1784', messaging: [
    { sender: { id: CLIENT }, recipient: { id: '1784' }, message: { mid: 'm1', text: 'Привет' } },
    { sender: { id: '1784' }, recipient: { id: CLIENT }, message: { mid: 'm2', text: 'Здравствуйте', is_echo: true } },
    { sender: { id: CLIENT }, recipient: { id: '1784' }, message: { mid: 'm3', attachments: [{}] } },
    { sender: { id: CLIENT }, recipient: { id: '1784' }, read: { mid: 'm1' } },
  ] }] });
  assert.deepEqual(msgs.map(m => [m.mid, m.isEcho, m.hasAttachment]), [['m1', false, false], ['m2', true, false], ['m3', false, true]]);
  assert.deepEqual(parseWebhook({ object: 'page', entry: [] }), []);
});

test('обрезка до 1000 байт', () => {
  const long = 'я'.repeat(800); // 1600 байт
  const c = clip(long, 1000);
  assert.ok(new TextEncoder().encode(c).length <= 1000);
  assert.ok(c.endsWith('…'));
  assert.equal(clip('коротко', 1000), 'коротко');
});

function igSetup(mode: 'draft' | 'auto') {
  const sent: any[] = [];
  const gets: string[] = [];
  // Переписка, которую «вернёт» Instagram (новые первыми, как в API)
  const thread: { message: string; from: { id: string } }[] = [];
  const fakeFetch = (async (url: string, init: any = {}) => {
    if (!init.method || init.method === 'GET') {
      gets.push(url);
      if (url.includes('/conversations')) return new Response(JSON.stringify({ data: [{ messages: { data: thread } }] }), { status: 200 });
      return new Response(JSON.stringify({ name: 'Алёна Петрова', username: 'alena' }), { status: 200 });
    }
    sent.push({ url, body: JSON.parse(init.body ?? '{}'), auth: init.headers.authorization });
    return new Response(JSON.stringify({ recipient_id: CLIENT, message_id: 'out' + sent.length }), { status: 200 });
  }) as unknown as typeof fetch;
  const seen: number[] = [];
  const histories: Turn[][] = [];
  const think: Think = async h => {
    seen.push(h.length);
    histories.push(h);
    return /доставк/i.test(h.at(-1)!.text)
      ? { action: 'reply', reply: 'Доставка 5–15 дней 🙌', reason: 'доставка' }
      : { action: 'handoff', reply: 'Сейчас посмотрю и напишу 🙌', reason: 'заказ' };
  };
  const t = biz({ think, fetch: fakeFetch, config: { assistantMode: mode, instagram: IG } });
  const dm = (text: string, mid: string): IgMessage => ({ senderId: CLIENT, recipientId: IG.accountId, mid, text, isEcho: false, hasAttachment: false });
  const echo = (text: string, mid: string): IgMessage => ({ senderId: IG.accountId, recipientId: CLIENT, mid, text, isEcho: true, hasAttachment: false });
  return { ...t, sent, seen, histories, thread, gets, dm, echo };
}

test('Instagram: черновик в Telegram, отправка кнопкой в директ', async () => {
  const t = igSetup('draft');
  await t.connect({ can_reply: true }); // так бот узнаёт чат Алии для черновиков
  t.clear();
  await t.handleInstagram([t.dm('Сколько идёт доставка?', 'm1')]);
  const card = t.calls.find(c => c.method === 'sendMessage' && /Предлагаю ответить/.test(c.payload.text))!;
  assert.equal(card.payload.chat_id, t.OWNER_CHAT);
  assert.match(card.payload.text, /Instagram/);
  assert.match(card.payload.text, /@alena \(Алёна Петрова\)/);
  assert.equal(t.sent.length, 0);

  const data = (card.payload.reply_markup.inline_keyboard.flat() as any[]).find(b => b.callback_data.startsWith('as:send:')).callback_data;
  await t.cb(t.OWNER, data);
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].url, 'https://graph.test/v27.0/1784/messages');
  assert.equal(t.sent[0].auth, 'Bearer tok');
  assert.deepEqual(t.sent[0].body, { recipient: { id: CLIENT }, message: { text: 'Доставка 5–15 дней 🙌' } });

  // Эхо собственного ответа не ставит помощника на паузу
  await t.handleInstagram([t.echo('Доставка 5–15 дней 🙌', 'e1')]);
  await t.handleInstagram([t.dm('А в Казань доставка так же?', 'm2')]);
  assert.equal(t.seen.length, 2);
});

test('Instagram: повтор события и вложения без текста игнорируются', async () => {
  const t = igSetup('draft');
  await t.connect({ can_reply: true });
  await t.handleInstagram([t.dm('Сколько доставка?', 'm1')]);
  await t.handleInstagram([t.dm('Сколько доставка?', 'm1')]);
  await t.handleInstagram([{ ...t.dm('', 'm3'), hasAttachment: true }]);
  assert.equal(t.seen.length, 1);
});

test('Instagram: Алия ответила сама — помощник молчит', async () => {
  const t = igSetup('auto');
  await t.connect({ can_reply: true });
  await t.handleInstagram([t.echo('Привет! Сейчас расскажу', 'e1')]);
  await t.handleInstagram([t.dm('Сколько доставка?', 'm1')]);
  assert.equal(t.seen.length, 0);
  assert.equal(t.sent.length, 0);
});

test('Instagram: автоответ и вызов Алии', async () => {
  const t = igSetup('auto');
  await t.connect({ can_reply: true });
  t.clear();
  await t.handleInstagram([t.dm('Сколько доставка?', 'm1')]);
  assert.equal(t.sent.at(-1).body.message.text, 'Доставка 5–15 дней 🙌');
  await t.handleInstagram([t.dm('Хочу заказать куртку', 'm2')]);
  assert.match(t.sent.at(-1).body.message.text, /Сейчас посмотрю/);
  assert.ok(t.did('sendMessage', p => p.chat_id === t.OWNER_CHAT && /Нужны вы/.test(p.text) && /куртку/.test(p.text)));
});

test('Instagram: помощник видит прошлые сообщения Алии и молчит на смайлик', async () => {
  const t = igSetup('draft');
  await t.connect({ can_reply: true });
  t.clear();
  // Алия написала первой ещё до включения помощника, клиентка ответила смайликом
  t.thread.push({ message: '😂', from: { id: CLIENT } }, { message: 'Ваш заказ уже в пути, трек пришлю вечером', from: { id: IG.accountId } });
  await t.handleInstagram([t.dm('😂', 'm1')]);
  assert.equal(t.seen.length, 0); // реакция без слов: черновика нет
  assert.ok(!t.calls.some(c => c.method === 'sendMessage' && /Предлагаю ответить/.test(c.payload.text)));

  t.thread.unshift({ message: 'А доставка в Казань сколько идёт?', from: { id: CLIENT } });
  await t.handleInstagram([t.dm('А доставка в Казань сколько идёт?', 'm2')]);
  assert.deepEqual(t.histories[0], [
    { role: 'aliia', text: 'Ваш заказ уже в пути, трек пришлю вечером' },
    { role: 'client', text: '😂' },
    { role: 'client', text: 'А доставка в Казань сколько идёт?' },
  ]);
  assert.ok(t.gets.some(u => u.includes('/1784/conversations?platform=instagram&user_id=9001')));
});

test('Instagram: Алия правит черновик и отправляет свой вариант', async () => {
  const t = igSetup('draft');
  await t.connect({ can_reply: true });
  t.clear();
  await t.handleInstagram([t.dm('Сколько идёт доставка?', 'm1')]);
  const card = t.calls.find(c => c.method === 'sendMessage' && /Предлагаю ответить/.test(c.payload.text))!;
  const btn = (re: RegExp) => (card.payload.reply_markup.inline_keyboard.flat() as any[]).find(b => re.test(b.callback_data)).callback_data;

  await t.cb(t.OWNER, btn(/^as:edit:/));
  const prompt = t.calls.filter(c => c.method === 'sendMessage').at(-1)!.payload;
  assert.match(prompt.text, /<code>Доставка 5–15 дней 🙌<\/code>/);
  assert.equal(prompt.reply_markup.force_reply, true);
  assert.equal(t.sent.length, 0);

  await t.pm(t.OWNER_CHAT, 'Доставка около 2 недель до пункта СДЭК 🌷');
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].body.message.text, 'Доставка около 2 недель до пункта СДЭК 🌷');
  assert.ok(t.did('sendMessage', p => p.text === 'Отправлено ✅'));

  // Черновик использован: следующее сообщение Алии боту клиенту не уходит, повторная кнопка не срабатывает
  await t.pm(t.OWNER_CHAT, 'просто заметка');
  assert.equal(t.sent.length, 1);
  await t.cb(t.OWNER, btn(/^as:send:/));
  assert.equal(t.sent.length, 1);
});

test('Instagram: без настроек ничего не делает', async () => {
  const t = biz({ think: async () => ({ action: 'reply', reply: 'x', reason: '' }) });
  await t.connect({ can_reply: true });
  t.clear();
  await t.handleInstagram([{ senderId: CLIENT, recipientId: '1', mid: 'm', text: 'привет', isEcho: false, hasAttachment: false }]);
  assert.equal(t.calls.length, 0);
});

test('обучение: один раз изучает ответы Алии в директе с момента запуска', async () => {
  const gets: string[] = [];
  const conv = (updated: string, msgs: [string, string, string][]) => ({ updated_time: updated,
    messages: { data: msgs.map(([from, message, created_time]) => ({ from: { id: from }, message, created_time })).reverse() } });
  const fakeFetch = (async (url: string) => {
    gets.push(url);
    return new Response(JSON.stringify({ data: [
      conv('2023-11-20T10:00:00Z', [
        [CLIENT, 'Красотка!', '2023-11-20T09:00:00Z'],
        [IG.accountId, 'Спасибо ☺️', '2023-11-20T09:05:00Z'],
        [CLIENT, 'Сколько доставка в Казань?', '2023-11-20T09:10:00Z'],
        [IG.accountId, 'Около 2 недель до СДЭК 🌷', '2023-11-20T09:20:00Z'],
      ]),
      conv('2023-01-01T00:00:00Z', [[CLIENT, 'старое', '2023-01-01T00:00:00Z'], [IG.accountId, 'старый ответ', '2023-01-01T00:01:00Z']]),
    ], paging: { next: 'https://graph.test/next' } }), { status: 200 });
  }) as unknown as typeof fetch;
  const got: any[] = [];
  const suggest = async (edits: any[]) => { got.push(edits); return ['На комплименты отвечаю «Спасибо ☺️».']; };
  const examples: any[] = [];
  const t = biz({ think: async (_h, _n, l) => { examples.push(structuredClone(l?.examples)); return { action: 'reply', reply: 'x', reason: '' }; },
    suggest, fetch: fakeFetch, config: { assistantMode: 'draft', instagram: IG, assistantSince: Date.parse('2023-11-15T00:00:00Z') } });
  await t.connect({ can_reply: true });
  t.clear();
  await t.tick(7 * 3600_000); // днём по Бангкоку
  await t.tick(60_000);
  assert.equal(gets.filter(u => u.includes('/conversations') || u.includes('/next')).length, 1, 'один раз и без следующих страниц: дальше старые переписки');
  assert.deepEqual(got[0].map((e: any) => [e.q, e.final, e.draft]), [['Красотка!', 'Спасибо ☺️', ''], ['Сколько доставка в Казань?', 'Около 2 недель до СДЭК 🌷', '']]);
  assert.ok(t.did('sendMessage', p => p.chat_id === t.OWNER_CHAT && /изучил ваши ответы в директе/.test(p.text)));
  await t.dm(t.STRANGER, 'Привет');
  assert.equal(examples.at(-1).length, 2);
});

test('разбор комментариев из вебхука (оба формата Meta)', () => {
  const fb = parseComments({ object: 'instagram', entry: [{ id: '1784', changes: [
    { field: 'comments', value: { comment_id: 'c1', text: 'Сколько доставка?', from: { id: CLIENT, username: 'alena' }, media: { id: 'p1' } } },
    { field: 'mentions', value: { comment_id: 'x' } },
  ] }] });
  assert.deepEqual(fb, [{ id: 'c1', text: 'Сколько доставка?', fromId: CLIENT, username: 'alena', mediaId: 'p1', parentId: undefined }]);
  const ig = parseComments({ object: 'instagram', entry: [{ id: '1784', field: 'comments', value: { id: 'c2', text: 'ок', from: { id: CLIENT } } }] });
  assert.equal(ig[0].id, 'c2');
  assert.deepEqual(parseComments({ object: 'instagram', entry: [{ messaging: [] }] }), []);
});

test('Instagram: комментарий — только черновик, даже в режиме «сам отвечает»; ответ уходит в комментарии', async () => {
  const t = igSetup('auto');
  await t.connect({ can_reply: true });
  t.clear();
  const c = (id: string, text: string, extra: Partial<IgComment> = {}): IgComment => ({ id, text, fromId: CLIENT, username: 'alena', mediaId: 'p1', ...extra });
  await t.handleComments([c('c1', 'А сколько идёт доставка?')]);
  await t.handleComments([c('c1', 'А сколько идёт доставка?')]); // повтор события
  await t.handleComments([c('c2', '😍😍')]); // реакция: молчим
  await t.handleComments([c('c3', 'Цена?')]); // для Алии: карточки нет, она видит комментарий в Instagram
  assert.equal(t.seen.length, 2);
  assert.equal(t.sent.length, 0, 'публично сам не пишет');
  const cards = t.calls.filter(x => x.method === 'sendMessage' && /Предлагаю ответить/.test(x.payload.text));
  assert.equal(cards.length, 1);
  assert.match(cards[0].payload.text, /@alena под постом \(комментарий/);
  const data = (cards[0].payload.reply_markup.inline_keyboard.flat() as any[]).find(b => b.callback_data.startsWith('as:send:')).callback_data;
  await t.cb(t.OWNER, data);
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].url, 'https://graph.test/v27.0/c1/replies');
  assert.deepEqual(t.sent[0].body, { message: 'Доставка 5–15 дней 🙌' });
});

test('Instagram: Алия сама ответила на комментарий — черновик убирается', async () => {
  const t = igSetup('draft');
  await t.connect({ can_reply: true });
  await t.handleComments([{ id: 'c1', text: 'Сколько доставка?', fromId: CLIENT }]);
  t.clear();
  await t.handleComments([{ id: 'r1', text: 'Около 2 недель 🌷', fromId: IG.accountId, parentId: 'c1' }]);
  assert.ok(t.did('deleteMessage'));
});

test('разбор вебхука: ответ на сторис и отметка в сторис', () => {
  const ev = (message: any) => ({ object: 'instagram', entry: [{ messaging: [{ sender: { id: CLIENT }, recipient: { id: IG.accountId }, message: { mid: 'm' + Math.random(), ...message } }] }] });
  assert.equal(parseWebhook(ev({ text: '🔥', reply_to: { story: { id: 's1', url: 'https://cdn/x' } } }))[0].story, 'reply');
  assert.equal(parseWebhook(ev({ attachments: [{ type: 'story_mention', payload: { url: 'https://cdn/y' } }] }))[0].story, 'mention');
  assert.equal(parseWebhook(ev({ text: 'Привет' }))[0].story, undefined);
});

test('Instagram: реакция на сторис — черновик короткого ответа, даже в режиме «сам отвечает»', async () => {
  const sent: any[] = [];
  const fakeFetch = (async (url: string, init: any = {}) => {
    if (!init.method || init.method === 'GET') {
      if (url.includes('/conversations')) return new Response(JSON.stringify({ data: [{ messages: { data: [{ message: '😍', from: { id: CLIENT } }] } }] }), { status: 200 });
      return new Response(JSON.stringify({ username: 'alena' }), { status: 200 });
    }
    sent.push({ url, body: JSON.parse(init.body ?? '{}') });
    return new Response(JSON.stringify({ message_id: 'out' }), { status: 200 });
  }) as unknown as typeof fetch;
  const asked: string[] = [];
  const think: Think = async h => { asked.push(h.at(-1)!.text); return { action: 'reply', reply: 'Спасибо ☺️', reason: 'реакция на сторис' }; };
  const t = biz({ think, fetch: fakeFetch, config: { assistantMode: 'auto', instagram: IG } });
  await t.connect({ can_reply: true });
  t.clear();
  const base = { senderId: CLIENT, recipientId: IG.accountId, isEcho: false, hasAttachment: false };
  await t.handleInstagram([{ ...base, mid: 's1', text: '😍', story: 'reply' }]);
  await t.handleInstagram([{ ...base, mid: 's2', text: '', hasAttachment: true, story: 'mention' }]);
  assert.deepEqual(asked, ['[Ответ на вашу сторис] 😍', '[Отметил(а) вас в своей сторис]']);
  assert.equal(sent.length, 0, 'сам не отправляет');
  const cards = t.calls.filter(c => c.method === 'sendMessage' && /Предлагаю ответить/.test(c.payload.text));
  assert.equal(cards.length, 2);
  assert.match(cards[0].payload.text, /ответ на сторис/);
  assert.match(cards[1].payload.text, /отметка в сторис/);
});
