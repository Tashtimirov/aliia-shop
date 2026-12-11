import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findThb, parseAmount, priceRub } from '../src/orders/pricing.ts';
import { biz, user } from './helpers.ts';

test('цены: как считает Алия (× 3,9), минимум комиссии', () => {
  assert.equal(priceRub(1490), 5820); // брюки на флисе: 1490 × 3,0 + 30 % = 5811 → 5820 (Алия пишет 5 800 ₽)
  assert.equal(priceRub(400), 2500); // 1200 + минимум 1300
  assert.equal(findThb('M, чёрный, 990 бат'), 990);
  assert.equal(findThb('размер 42, ฿1,290'), 1290);
  assert.equal(findThb('размер 42'), null, 'число без валюты не цена');
  assert.deepEqual(parseAmount('1 490'), { thb: 1490 });
  assert.deepEqual(parseAmount('5800 ₽'), { rub: 5800 });
  assert.equal(parseAmount('завтра'), null);
});

const CLIENT = 777;

function shop() {
  const t = biz();
  let uid = 90_000;
  const pm = (from: number, text: string, extra: any = {}) => t.bot.handleUpdate({ update_id: ++uid,
    message: { message_id: uid, date: 0, chat: { id: from, type: 'private', first_name: 'x' }, from: user(from, { first_name: 'Мария' }), text, ...extra } } as any);
  const photo = (from: number, caption?: string) => t.bot.handleUpdate({ update_id: ++uid,
    message: { message_id: uid, date: 0, chat: { id: from, type: 'private', first_name: 'x' }, from: user(from), photo: [{ file_id: 'small', width: 1, height: 1, file_unique_id: 's' }, { file_id: 'big', width: 9, height: 9, file_unique_id: 'b' }], caption } } as any);
  const cb = (from: number, data: string) => t.bot.handleUpdate({ update_id: ++uid,
    callback_query: { id: String(uid), from: user(from), chat_instance: 'c', data,
      message: { message_id: 1, date: 0, chat: { id: from, type: 'private', first_name: 'x' } } } } as any);
  const to = (chat: number) => t.calls.filter(c => c.method === 'sendMessage' && c.payload.chat_id === chat);
  const lastTo = (chat: number) => to(chat).at(-1)?.payload;
  const button = (chat: number, prefix: string) => {
    for (const c of to(chat).reverse()) {
      const b = (c.payload.reply_markup?.inline_keyboard?.flat() ?? []).find((x: any) => x.callback_data?.startsWith(prefix));
      if (b) return b.callback_data as string;
    }
    throw new Error('нет кнопки ' + prefix);
  };
  return { ...t, pm, photo, cb, lastTo, button };
}

test('заказ по ссылке с любого сайта: корзина → Алия → сумма → оплата → выкуп → трек', async () => {
  const t = shop();
  await t.connect({ can_reply: true }); // Алия подключила бота: карточки идут ей

  await t.pm(CLIENT, '/start', { entities: [{ type: 'bot_command', offset: 0, length: 6 }] });
  assert.match(t.lastTo(CLIENT).text, /любого сайта/);

  await t.pm(CLIENT, 'https://www.zara.com/th/en/wool-coat-p01234.html');
  assert.match(t.lastTo(CLIENT).text, /размер, цвет/);
  await t.pm(CLIENT, 'S, бежевый, 1 490 бат');
  assert.match(t.lastTo(CLIENT).text, /zara\.com[\s\S]*S, бежевый[\s\S]*5\s820 ₽/);

  await t.photo(CLIENT, 'Uniqlo сумка, красная, 400 бат'); // второй товар скриншотом, подпись сразу
  assert.match(t.lastTo(CLIENT).text, /2\. товар со скриншота[\s\S]*Примерно/);

  await t.cb(CLIENT, 'ord:submit');
  assert.match(t.lastTo(CLIENT).text, /Заказ №1 отправлен/);
  assert.ok(t.did('sendPhoto', p => p.chat_id === t.OWNER_CHAT && p.photo === 'big'), 'скриншот переслан Алие');
  assert.match(t.lastTo(t.OWNER_CHAT).text, /Заказ №1[\s\S]*U777[\s\S]*zara\.com/);

  // Чужой человек не может нажимать кнопки Алии
  await t.cb(CLIENT, 'ord:price:1');
  assert.ok(!t.did('sendMessage', p => p.chat_id === CLIENT && /сумму по сайту/.test(p.text)));

  await t.cb(t.OWNER, t.button(t.OWNER_CHAT, 'ord:price:'));
  await t.pm(t.OWNER, '1890');
  assert.match(t.lastTo(CLIENT).text, /Сумма: <b>7\s380 ₽<\/b>[\s\S]*Реквизиты для оплаты пришлёт Алия/);

  await t.cb(CLIENT, t.button(CLIENT, 'ord:paidclaim:'));
  assert.ok(t.did('sendMessage', p => p.chat_id === t.OWNER_CHAT && /отметил оплату/.test(p.text)));

  await t.cb(t.OWNER, 'ord:paid:1');
  assert.match(t.lastTo(CLIENT).text, /Оплата заказа №1 получена/);
  await t.cb(t.OWNER, 'ord:bought:1');
  assert.match(t.lastTo(CLIENT).text, /выкуплен/);

  await t.pm(t.OWNER, '/orders', { entities: [{ type: 'bot_command', offset: 0, length: 7 }] });
  assert.match(t.lastTo(t.OWNER).text, /№1 · 🛍 выкуплен/);

  await t.cb(t.OWNER, 'ord:ship:1');
  await t.pm(t.OWNER, '1234567890');
  assert.match(t.lastTo(CLIENT).text, /отправлен[\s\S]*1234567890[\s\S]*cdek\.ru/);
  assert.ok(t.did('editMessageText', p => /📦 отправлен/.test(p.text)), 'карточка Алии обновлена');

  await t.pm(t.OWNER, '/orders', { entities: [{ type: 'bot_command', offset: 0, length: 7 }] });
  assert.match(t.lastTo(t.OWNER).text, /Открытых заказов нет/);
});

test('сумма в рублях и «нет в наличии»', async () => {
  const t = shop();
  await t.connect({ can_reply: true });
  await t.pm(CLIENT, 'https://shop.lazada.co.th/x.html 2 шт');
  await t.cb(CLIENT, 'ord:submit');
  await t.cb(t.OWNER, 'ord:price:1');
  await t.pm(t.OWNER, 'не знаю');
  assert.match(t.lastTo(t.OWNER).text, /Не понял сумму/);
  await t.pm(t.OWNER, '4500 ₽');
  assert.match(t.lastTo(CLIENT).text, /4\s500 ₽/);

  await t.pm(CLIENT, 'https://www2.hm.com/th_en/productpage.1.html');
  await t.pm(CLIENT, 'L');
  await t.cb(CLIENT, 'ord:submit');
  await t.cb(t.OWNER, 'ord:na:2');
  assert.match(t.lastTo(CLIENT).text, /нет в наличии/);
});

test('без корзины обычный текст не превращается в заказ', async () => {
  const t = shop();
  await t.pm(CLIENT, 'Здравствуйте, а когда будет распродажа?');
  assert.ok(!t.did('sendMessage', p => p.chat_id === CLIENT && /Ваш заказ/.test(p.text ?? '')));
});

test('CRM: вход по ссылке из бота, список заказов, клиенты, заметка', async () => {
  const { handleCrm } = await import('../src/orders/crm.ts');
  const t = shop();
  await t.connect({ can_reply: true });
  await t.pm(CLIENT, 'https://www.zara.com/th/en/coat.html S, 1490 бат');
  await t.cb(CLIENT, 'ord:submit');
  await t.cb(t.OWNER, 'ord:price:1');
  await t.pm(t.OWNER, '1490');

  const now = () => 1_700_000_000_000;
  const crm = (path: string, init: RequestInit = {}) => handleCrm(new Request('https://w.dev' + path, init), new URL('https://w.dev' + path), { store: t.store, now, botToken: 'x' });

  // Без входа CRM закрыта, клиент не может получить ссылку
  assert.equal((await crm('/crm'))!.status, 401);
  await t.store.set('crm:origin', 'https://w.dev', now() + 1e9);
  await t.pm(CLIENT, '/crm', { entities: [{ type: 'bot_command', offset: 0, length: 4 }] });
  assert.ok(!t.did('sendMessage', p => p.chat_id === CLIENT && /crm\/login/.test(p.text)));

  await t.pm(t.OWNER, '/crm', { entities: [{ type: 'bot_command', offset: 0, length: 4 }] });
  const link = t.lastTo(t.OWNER).text.match(/https:\/\/w\.dev(\/crm\/login\?t=\w+)/)![1];
  const login = await crm(link);
  assert.equal(login!.status, 303);
  const sid = login!.headers.get('set-cookie')!.match(/crm=(\w+)/)![1];
  assert.equal((await crm(link))!.status, 403, 'ссылка одноразовая');

  const headers = { cookie: `crm=${sid}` };
  const list = await (await crm('/crm', { headers }))!.text();
  assert.match(list, /№1[\s\S]*U777[\s\S]*zara\.com[\s\S]*5\s820 ₽[\s\S]*сумма отправлена/);
  assert.match(await (await crm('/crm?status=all&q=нет-такого', { headers }))!.text(), /Заказов нет/);

  const saved = await crm('/crm/o/1', { method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body: 'note=VIP+клиент' });
  assert.equal(saved!.status, 303);
  assert.match(await (await crm('/crm/o/1', { headers }))!.text(), /VIP клиент/);
  assert.match(await (await crm('/crm/clients', { headers }))!.text(), /Клиенты · 1[\s\S]*U777[\s\S]*5\s820 ₽/);
  assert.equal(await crm('/other', { headers }), null);
});
