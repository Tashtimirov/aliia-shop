import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_ALLOWED_LINKS } from '../src/config.ts';
import { dmSpamReason, extractUrls, findPhone, isAllowedUrl } from '../src/filters.ts';
import { ALIIA, BOT_ID, CLIENT, GROUP, SPAMMER, biz, setup, user } from './helpers.ts';

// ---------- Фильтры ----------

test('белый список ссылок', () => {
  const ok = (u: string) => isAllowedUrl(u, DEFAULT_ALLOWED_LINKS);
  assert.ok(ok('https://www.uniqlo.com/th/en/products/E465185-000/00'));
  assert.ok(ok('uniqlo.com/th'));
  assert.ok(ok('https://t.me/fromthailand_rus/123'));
  assert.ok(ok('https://T.me/FromThailand_rus'));
  assert.ok(ok('https://www.instagram.com/aliia.buyer/'));
  assert.ok(ok('https://t.me/aliiabuyer_bot?start=ref_1'));
  assert.ok(!ok('https://t.me/fromthailand_rus_fake'));
  assert.ok(!ok('https://t.me/+AbCdEf'));
  assert.ok(!ok('https://instagram.com/other'));
  assert.ok(!ok('https://uniqlo.com.evil.ru/'));
  assert.ok(!ok('https://bit.ly/xyz'));
  assert.ok(!ok('tg://resolve?domain=spam'));
});

test('голые ссылки t.me в тексте', () => {
  assert.deepEqual(extractUrls('заходи t . me/ spamchat'), ['t.me/spamchat']);
  assert.deepEqual(extractUrls('пиши wa.me/66812345678'), ['wa.me/66812345678']);
});

test('номера телефонов', () => {
  for (const p of ['+7 999 123-45-67', '8 (999) 123-45-67', '89991234567', '9991234567', '+66 81 234 5678',
    '081-234-5678', '+66812345678', 'звоните +7(912)000-11-22 вечером']) {
    assert.ok(findPhone(p), `должен найти: ${p}`);
  }
  for (const p of ['1 290 бат', 'цена 2590, скидка 30%', 'размер 170/92A', 'заказ №123456', 'трек 1234567890',
    '2026-12-08', 'артикул E465185-000']) {
    assert.equal(findPhone(p), null, `ложное срабатывание: ${p}`);
  }
});

// ---------- Бот на фейковом Telegram API ----------

const deleted = (t: ReturnType<typeof setup>, id?: number) => t.did('deleteMessage', p => id === undefined || p.message_id === id);

test('обычные сообщения и ссылки Uniqlo/канала не трогаем', async () => {
  const t = setup();
  await t.msg(CLIENT, 'Здравствуйте! Есть такая кофта в M? https://www.uniqlo.com/th/en/products/E465185-000',
    { entities: [{ type: 'url', offset: 39, length: 55 }] });
  await t.msg(CLIENT, 'цена 1 290 бат?');
  await t.msg(CLIENT, 'подписывайтесь t.me/fromthailand_rus');
  assert.ok(!deleted(t));
});

test('чужая ссылка: удаление, предупреждения, бан на третий раз', async () => {
  const t = setup();
  const spam = (n: number) => t.msg(SPAMMER, `Заработок ${n} https://bit.ly/x${n}`, { entities: [{ type: 'url', offset: 12, length: 20 }] });
  await spam(1);
  assert.ok(deleted(t));
  assert.match(t.lastText(), /Предупреждение 1 из 2/);
  await spam(2);
  assert.ok(!t.did('banChatMember'));
  await spam(3);
  assert.ok(t.did('banChatMember', p => p.user_id === SPAMMER));
});

test('скрытая ссылка в тексте и кнопка-ссылка тоже ловятся', async () => {
  const t = setup();
  await t.msg(CLIENT, 'жми сюда', { entities: [{ type: 'text_link', offset: 0, length: 3, url: 'https://scam.example' }] });
  assert.ok(deleted(t));
  t.clear();
  await t.msg(CLIENT, 'привет', { reply_markup: { inline_keyboard: [[{ text: 'Бонус', url: 'https://scam.example' }]] } });
  assert.ok(deleted(t));
});

test('реклама @канала удаляется, упоминание человека нет', async () => {
  const t = setup();
  await t.msg(CLIENT, '@masha смотри', { entities: [{ type: 'mention', offset: 0, length: 6 }] });
  assert.ok(!deleted(t));
  await t.msg(SPAMMER, 'Лучшие цены @spam_channel', { entities: [{ type: 'mention', offset: 12, length: 13 }] });
  assert.ok(deleted(t));
  assert.match(t.lastText(), /реклама/);
});

test('номер телефона скрывается без предупреждения', async () => {
  const t = setup();
  await t.msg(CLIENT, 'мой номер +7 999 123-45-67, позвоните');
  assert.ok(deleted(t));
  assert.match(t.lastText(), /номером телефона/);
  assert.ok(!t.lastText().includes('999'));
  await t.msg(CLIENT, 'x', { contact: { phone_number: '+79991234567', first_name: 'M' }, text: undefined });
  assert.equal(t.calls.filter(c => c.method === 'deleteMessage').length, 2);
});

test('админы могут всё', async () => {
  const t = setup();
  await t.msg(ALIIA, 'мой номер +66 81 234 5678, пишите https://wa.me/66812345678', { entities: [{ type: 'url', offset: 34, length: 25 }] });
  assert.ok(!deleted(t));
});

test('флуд: мут после 5 сообщений за 10 секунд', async () => {
  const t = setup();
  for (let i = 0; i < 5; i++) await t.msg(CLIENT, `сообщение ${i}`);
  assert.ok(!t.did('restrictChatMember'));
  await t.msg(CLIENT, 'ещё');
  assert.ok(t.did('restrictChatMember', p => p.user_id === CLIENT && p.permissions.can_send_messages === false));
});

test('повтор одного текста 3 раза: мут', async () => {
  const t = setup();
  for (let i = 0; i < 3; i++) { await t.msg(SPAMMER, 'Купи  крипту  СЕЙЧАС'); await t.tick(20_000); }
  assert.ok(t.did('restrictChatMember', p => p.user_id === SPAMMER));
});

test('пересылка из чужого канала удаляется, из канала Алии нет', async () => {
  const t = setup();
  await t.msg(CLIENT, 'пост', { forward_origin: { type: 'channel', date: 0, message_id: 1, chat: { id: -200, type: 'channel', title: 'Алия', username: 'fromthailand_rus' } } });
  assert.ok(!deleted(t));
  await t.msg(CLIENT, 'пост', { forward_origin: { type: 'channel', date: 0, message_id: 1, chat: { id: -300, type: 'channel', title: 'Спам', username: 'spam' } } });
  assert.ok(deleted(t));
});

test('сообщение от имени чужого канала: удалить и заблокировать канал', async () => {
  const t = setup();
  await t.msg(777000, 'реклама', { sender_chat: { id: -300, type: 'channel', title: 'Спам', username: 'spam' } });
  assert.ok(t.did('banChatSenderChat', p => p.sender_chat_id === -300));
});

test('капча: правильный ответ открывает доступ', async () => {
  const t = setup();
  await t.join(user(CLIENT), CLIENT);
  assert.ok(t.did('restrictChatMember', p => p.user_id === CLIENT && p.permissions.can_send_messages === false));
  const captcha = t.calls.find(c => c.method === 'sendMessage')!.payload;
  const answer = captcha.text.match(/нажмите на (\S+)/)[1];
  // Чужой не может нажать за новичка
  await t.cb(SPAMMER, `cap:${CLIENT}:${answer}`);
  assert.ok(await t.pending(CLIENT));
  t.clear();
  await t.cb(CLIENT, `cap:${CLIENT}:${answer}`);
  assert.equal(await t.pending(CLIENT), null);
  assert.ok(t.did('restrictChatMember', p => p.user_id === CLIENT && p.permissions.can_send_messages === true));
  await t.tick(200_000); // таймер отменён, кика нет
  assert.ok(!t.did('banChatMember'));
});

test('капча: неверный ответ или молчание = выгнать', async () => {
  const t = setup();
  await t.join(user(CLIENT), CLIENT);
  const captcha = t.calls.find(c => c.method === 'sendMessage')!.payload;
  const answer = captcha.text.match(/нажмите на (\S+)/)[1];
  const wrong = captcha.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data).find((d: string) => !d.endsWith(answer));
  await t.cb(CLIENT, wrong);
  assert.ok(t.did('banChatMember', p => p.user_id === CLIENT) && t.did('unbanChatMember', p => p.user_id === CLIENT));

  const t2 = setup();
  await t2.join(user(SPAMMER), SPAMMER);
  await t2.msg(SPAMMER, 'пытаюсь писать до капчи');
  assert.ok(deleted(t2));
  await t2.tick(121_000);
  assert.ok(t2.did('banChatMember', p => p.user_id === SPAMMER));
});

test('бота, добавленного не админом, удаляем', async () => {
  const t = setup();
  await t.join({ id: 999, is_bot: true, first_name: 'Spam', username: 'spam_bot' }, CLIENT);
  assert.ok(t.did('banChatMember', p => p.user_id === 999));
  const t2 = setup();
  await t2.join({ id: 998, is_bot: true, first_name: 'Ok', username: 'good_bot' }, ALIIA);
  assert.ok(!t2.did('banChatMember'));
});

test('бот уходит из чужих групп', async () => {
  const t = setup();
  await t.bot.handleUpdate({ update_id: 9999, my_chat_member: { chat: { id: -777, type: 'supergroup', title: 'Чужая' },
    from: user(SPAMMER), date: 0, old_chat_member: { status: 'left', user: user(BOT_ID) },
    new_chat_member: { status: 'member', user: user(BOT_ID) } } } as any);
  assert.ok(t.did('leaveChat', p => p.chat_id === -777));
});

test('команды админа: /ban ответом', async () => {
  const t = setup();
  await t.msg(ALIIA, '/ban', { entities: [{ type: 'bot_command', offset: 0, length: 4 }],
    reply_to_message: { message_id: 42, date: 0, chat: { id: GROUP, type: 'supergroup' }, from: user(SPAMMER), text: 'спам' } });
  assert.ok(t.did('banChatMember', p => p.user_id === SPAMMER));
  assert.ok(deleted(t, 42));
  t.clear();
  await t.msg(CLIENT, '/ban', { entities: [{ type: 'bot_command', offset: 0, length: 4 }],
    reply_to_message: { message_id: 43, date: 0, chat: { id: GROUP, type: 'supergroup' }, from: user(ALIIA), text: 'x' } });
  assert.ok(!t.did('banChatMember'));
});

test('уведомления бота удаляются сами через 30 секунд', async () => {
  const t = setup();
  await t.msg(CLIENT, 'мой номер +7 999 123-45-67');
  const noticeId = 5000 + t.calls.filter(c => c.method === 'sendMessage').length;
  await t.tick(10_000);
  assert.ok(!deleted(t, noticeId));
  await t.tick(25_000);
  assert.ok(deleted(t, noticeId));
});

test('в канал бот ничего не пишет, когда его делают админом', async () => {
  const t = setup();
  await t.bot.handleUpdate({ update_id: 9998, my_chat_member: { chat: { id: GROUP, type: 'channel', title: 'Канал' },
    from: user(ALIIA), date: 0, old_chat_member: { status: 'left', user: user(BOT_ID) },
    new_chat_member: { status: 'administrator', user: user(BOT_ID), can_delete_messages: true } } } as any);
  assert.ok(!t.did('sendMessage'));
});

// ---------- Личка Алии (Telegram Business) ----------

test('спам в личке: что считаем спамом', () => {
  const r = (t: string, e: any[] = []) => dmSpamReason(t, e, DEFAULT_ALLOWED_LINKS);
  assert.equal(r('Здравствуйте! Есть такая кофта? https://www.uniqlo.com/th/en/products/E465185-000'), null);
  assert.equal(r('мой номер +7 999 123-45-67, доставка в Казань'), null);
  assert.equal(r('подписалась на ваш канал t.me/fromthailand_rus'), null);
  assert.ok(r('вступай t.me/+AbCdEf'));
  assert.ok(r('пиши wa.me/66812345678'));
  assert.ok(r('смотри', [{ type: 'text_link', offset: 0, length: 6, url: 'https://bit.ly/x' }]));
  assert.ok(r('Пассивный доход от 5000 в день'));
  assert.ok(r('Покупаю USDT выгодно'));
});

test('личка: подключение, удаление спама, отчёт Алие', async () => {
  const t = biz();
  await t.connect();
  assert.match(t.lastText(), /подключён к вашей личке/);
  t.clear();

  await t.dm(t.STRANGER, 'Здравствуйте, есть M? https://www.uniqlo.com/th/en/products/E1', { entities: [{ type: 'url', offset: 22, length: 40 }] });
  await t.dm(t.STRANGER, 'мой номер +7 999 123-45-67');
  assert.equal(t.calls.length, 0, 'обычные сообщения клиентов не трогаем');

  await t.dm(t.STRANGER, 'Пассивный доход от 3000 в день, пиши');
  assert.ok(t.did('deleteBusinessMessages', p => p.business_connection_id === t.CONN));
  assert.ok(t.did('sendMessage', p => p.chat_id === t.OWNER_CHAT && /Удалил спам/.test(p.text) && /Пассивный доход/.test(p.text)));
  t.clear();

  await t.dm(t.STRANGER, 'Новый канал скидок @spam_channel', { entities: [{ type: 'mention', offset: 19, length: 13 }] });
  assert.ok(t.did('deleteBusinessMessages'));
  t.clear();

  await t.dm(t.OWNER, 'вот ссылка t.me/+secret на группу'); // сообщения самой Алии не трогаем
  assert.equal(t.calls.length, 0);
});

test('личка: без права удаления только предупреждает', async () => {
  const t = biz();
  await t.connect({});
  assert.match(t.lastText(), /без права удалять/);
  t.clear();
  await t.dm(t.STRANGER, 'вступай t.me/+AbCdEf');
  assert.ok(!t.did('deleteBusinessMessages'));
  assert.ok(t.did('sendMessage', p => p.chat_id === t.OWNER_CHAT && /удалить не смог/.test(p.text)));
});

test('личка: команды незнакомцев не вызывают ответов от имени Алии', async () => {
  const t = biz();
  await t.connect();
  t.clear();
  await t.dm(t.STRANGER, '/id', { entities: [{ type: 'bot_command', offset: 0, length: 3 }] });
  await t.dm(t.STRANGER, '/start', { entities: [{ type: 'bot_command', offset: 0, length: 6 }] });
  assert.equal(t.calls.length, 0);
});
