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

test('CRM-приложение: установка, вход по коду и по ссылке, главная, заказы, действия, клиенты', async () => {
  const { handleCrm } = await import('../src/orders/crm.ts');
  const t = shop();
  await t.connect({ can_reply: true });
  await t.pm(CLIENT, 'https://www.zara.com/th/en/coat.html S, 1490 бат');
  await t.cb(CLIENT, 'ord:submit');

  const crm = (path: string, init: RequestInit = {}) => handleCrm(new Request('https://w.dev' + path, init), new URL('https://w.dev' + path),
    { store: t.store, now: () => 1_700_000_000_000, botToken: 'x', actions: t.orders });
  const post = (path: string, body: string, headers: Record<string, string> = {}) => crm(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body });

  // Файлы приложения открыты, данные закрыты
  assert.match(await (await crm('/crm/manifest.webmanifest'))!.text(), /"display":"standalone"/);
  assert.equal((await crm('/crm/icon-192.png'))!.headers.get('content-type'), 'image/png');
  assert.match(await (await crm('/crm/orders'))!.text(), /Прислать код в Telegram/);

  // Вход по коду: бот присылает код Алие
  assert.match(await (await post('/crm/code', ''))!.text(), /Код из 6 цифр/);
  const code = t.lastTo(t.OWNER_CHAT).text.match(/(\d{6})/)![1];
  assert.equal((await post('/crm/login', 'code=000000'))!.status, 401);
  const login = await post('/crm/login', `code=${code}`);
  assert.equal(login!.status, 303);
  const headers = { cookie: `crm=${login!.headers.get('set-cookie')!.match(/crm=(\w+)/)![1]}` };
  assert.equal((await post('/crm/login', `code=${code}`))!.status, 401, 'код одноразовый');

  // Вход по ссылке из бота; клиенту ссылку не дают
  await t.store.set('crm:origin', 'https://w.dev', 2e12);
  await t.pm(CLIENT, '/crm', { entities: [{ type: 'bot_command', offset: 0, length: 4 }] });
  assert.ok(!t.did('sendMessage', p => p.chat_id === CLIENT && /crm\/login/.test(p.text)));
  await t.pm(t.OWNER, '/crm', { entities: [{ type: 'bot_command', offset: 0, length: 4 }] });
  const link = t.lastTo(t.OWNER).text.match(/https:\/\/w\.dev(\/crm\/login\?t=\w+)/)![1];
  assert.equal((await crm(link))!.status, 303);
  assert.equal((await crm(link))!.status, 401, 'ссылка одноразовая');

  assert.match(await (await crm('/crm', { headers }))!.text(), /Сделать сейчас[\s\S]*<b>1<\/b><span>указать сумму/);

  // Действия из приложения: клиент получает те же сообщения, что и от кнопок в Telegram
  await post('/crm/o/1', 'action=price&value=1490', headers);
  assert.match(t.lastTo(CLIENT).text, /5\s820 ₽/);
  const bad = await post('/crm/o/1', 'action=bought', headers);
  assert.match(bad!.headers.get('location')!, /err=/);
  await post('/crm/o/1', 'action=paid', headers);
  await post('/crm/o/1', 'action=bought', headers);
  await post('/crm/o/1', 'action=ship&value=1234567890', headers);
  assert.match(t.lastTo(CLIENT).text, /1234567890/);
  await post('/crm/o/1', 'action=note&value=VIP+клиент', headers);
  const detail = await (await crm('/crm/o/1', { headers }))!.text();
  assert.match(detail, /VIP клиент[\s\S]*История[\s\S]*ждёт проверки[\s\S]*оплачен[\s\S]*отправлен/);

  const home = await (await crm('/crm', { headers }))!.text();
  assert.match(home, /Доход ≈ <b[^>]*>[\d\s ]+฿/);
  assert.match(home, /1<\/b><span>оплаченный заказ/);
  assert.match(await (await crm('/crm/orders?status=all', { headers }))!.text(), /№1 · U777[\s\S]*отправлен/);
  assert.match(await (await crm('/crm/clients', { headers }))!.text(), /1<\/b><span>клиент[\s\S]*U777/);
  assert.equal(await crm('/other', { headers }), null);
});

test('доход Алии с заказа', async () => {
  const { income } = await import('../src/orders/crm.ts');
  const o = { rub: 5820, thb: 1490 } as any;
  assert.equal(Math.round(income(o, {})), Math.round(5820 / 2.7 - 1490)); // ≈ 666 бат
  assert.equal(Math.round(income({ rub: 3900 } as any, {})), Math.round(3900 / 2.7 - 1000));
});

test('иконка приложения: аватарка Instagram, иначе сумка', async () => {
  const { handleCrm } = await import('../src/orders/crm.ts');
  const { MemoryStore } = await import('../src/store.ts');
  const store = new MemoryStore();
  const jpg = new Uint8Array(500).fill(7);
  let apiCalls = 0, ok = true;
  const deps = {
    store, now: () => 1_000_000, botToken: 'x',
    avatarUrl: async () => { apiCalls++; return ok ? 'https://cdn.example/a.jpg' : undefined; },
    fetch: (async () => new Response(jpg, { headers: { 'content-type': 'image/jpeg' } })) as typeof fetch,
  };
  const icon = (p: string, d: import('../src/orders/crm.ts').CrmDeps = deps) => handleCrm(new Request('https://w.dev' + p), new URL('https://w.dev' + p), d);
  const r = (await icon('/crm/icon-180.png'))!;
  assert.equal(r.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), jpg);
  await icon('/crm/icon-512.png');
  assert.equal(apiCalls, 1); // картинка сохранена, Instagram второй раз не спрашиваем
  ok = false;
  const noAv = { ...deps, store: new MemoryStore() };
  assert.equal((await icon('/crm/icon-192.png', noAv))!.headers.get('content-type'), 'image/png');
  const { avatarUrl, ...plain } = deps;
  assert.equal((await icon('/crm/icon-192.png', { ...plain, store: new MemoryStore() }))!.headers.get('content-type'), 'image/png');
});

test('CRM: кнопка в Telegram, вход по подписи Telegram без ссылок и кодов', async () => {
  const { handleCrm, verifyInitData } = await import('../src/orders/crm.ts');
  const { createHmac } = await import('node:crypto');
  const TOKEN = '123:abc', NOW = 1_700_000_000_000;
  const sign = (userId: number, authSec = NOW / 1000) => {
    const p = new URLSearchParams({ auth_date: String(authSec), query_id: 'q', user: JSON.stringify({ id: userId, first_name: 'A' }) });
    const check = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(TOKEN).digest();
    p.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
    return p.toString();
  };
  assert.deepEqual(await verifyInitData(sign(5), TOKEN, NOW), { id: 5 });
  assert.equal(await verifyInitData(sign(5), 'other', NOW), null, 'чужая подпись');
  assert.equal(await verifyInitData(sign(5).replace('id%22%3A5', 'id%22%3A6'), TOKEN, NOW), null, 'подмена пользователя');
  assert.equal(await verifyInitData(sign(5, NOW / 1000 - 2 * 86400), TOKEN, NOW), null, 'старые данные');

  const t = shop();
  await t.connect({ can_reply: true });
  const crm = (path: string, init: RequestInit = {}) => handleCrm(new Request('https://w.dev' + path, init), new URL('https://w.dev' + path),
    { store: t.store, now: () => NOW, botToken: TOKEN, actions: t.orders });
  assert.match(await (await crm('/crm/tg'))!.text(), /telegram-web-app\.js/);
  assert.equal((await crm('/crm/tg', { method: 'POST', body: sign(CLIENT) }))!.status, 403, 'клиенту нельзя');
  const ok = await crm('/crm/tg', { method: 'POST', body: sign(t.OWNER) });
  assert.equal(ok!.status, 200);
  const cookie = ok!.headers.get('set-cookie')!.match(/crm=(\w+)/)![1];
  assert.match(await (await crm('/crm', { headers: { cookie: `crm=${cookie}` } }))!.text(), /Сделать сейчас/);

  // Кнопка «CRM» появляется у Алии сама, один раз
  await t.store.set('crm:origin', 'https://w.dev', 2e12);
  t.clear();
  await t.tick(60_000);
  await t.tick(60_000);
  assert.equal(t.calls.filter(c => c.method === 'setChatMenuButton').length, 1);
  assert.ok(t.did('setChatMenuButton', p => p.chat_id === t.OWNER_CHAT && p.menu_button.web_app.url === 'https://w.dev/crm/tg'));
});

test('CRM: перенос заказов из переписок Instagram с пометкой «проверить»', async () => {
  const { handleCrm } = await import('../src/orders/crm.ts');
  const t = shop();
  await t.connect({ can_reply: true });
  await t.pm(CLIENT, 'https://www.zara.com/th/en/coat.html S, 1490 бат');
  await t.cb(CLIENT, 'ord:submit'); // заказ №1 из бота
  const NOW = 1_700_000_000_000;
  const crm = (path: string, init: RequestInit = {}) => handleCrm(new Request('https://w.dev' + path, init), new URL('https://w.dev' + path),
    { store: t.store, now: () => NOW, botToken: 'x', actions: t.orders });
  await t.store.set('crm:s:' + 'a'.repeat(36), { via: 'test' }, 2e12);
  const headers = { cookie: `crm=${'a'.repeat(36)}` };
  const file = JSON.stringify({ orders: [
    { source: 'ig', igChat: 'inbox/anna_1', userId: -11, name: 'Анна', items: [{ url: 'https://www.uniqlo.com/th/x', note: 'брюки M' }], status: 'shipped', rub: 5800, track: '1234567890', createdAt: NOW - 90 * 864e5, check: ['сумма найдена в переписке, проверьте'] },
    { source: 'ig', igChat: 'inbox/olga_2', userId: -12, name: 'Ольга', items: [{ note: 'пуховик' }], status: 'paid', rub: null, createdAt: NOW - 3 * 864e5, check: ['выкуплен ли и отправлен?', 'сумма не найдена'] },
  ] });
  const upload = () => { const f = new FormData(); f.set('file', new Blob([file], { type: 'application/json' }), 'orders.json'); return crm('/crm/import', { method: 'POST', body: f, headers }); };
  assert.match(await (await upload())!.text(), /Перенесено: <b>2<\/b>/);
  assert.match(await (await upload())!.text(), /Перенесено: <b>0<\/b>, уже были: 2/, 'повторно не задваивает');
  assert.ok(t.did('sendMessage', p => p.chat_id === t.OWNER_CHAT && /перенесено 2 заказов[\s\S]*⚠️ Проверить/.test(p.text)));

  const list = await (await crm('/crm/orders?status=check', { headers }))!.text();
  assert.match(list, /⚠️ Проверить 2/);
  assert.match(list, /Анна · Instagram/);
  assert.match(await (await crm('/crm/o/2', { headers }))!.text(), /нужна проверка[\s\S]*сумма найдена в переписке/);

  t.clear();
  const post = (path: string, body: string) => crm(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body });
  await post('/crm/o/2', 'action=verify');
  await post('/crm/o/3', 'action=notorder');
  assert.ok(!t.calls.some(c => c.method === 'sendMessage'), 'клиентам из Instagram в Telegram не пишем');
  assert.doesNotMatch(await (await crm('/crm/orders?status=all', { headers }))!.text(), /⚠️ Проверить/);
  assert.match(await (await crm('/crm/o/3', { headers }))!.text(), /отменён/);
  // Шаги заказа из Instagram тоже не пишут клиенту в Telegram
  assert.equal(await t.orders.run(3, 'bought'), 'Заказ уже отменён.');
});

test('перенос заказов файлом в боте: Алия присылает orders.json, повторно не задваивает', async () => {
  const file = { orders: [
    { userId: -1, igChat: 'chat1', name: 'Клиент', status: 'shipped', createdAt: 1_760_000_000_000, items: [{ note: 'брюки' }], rub: 5800, track: '1234567890', check: ['сумма из переписки'] },
    { userId: -1, igChat: 'chat2', name: 'Клиент 2', status: 'paid', createdAt: 1_760_000_100_000, items: [] },
  ] };
  const fakeFetch = (async (url: string) => {
    assert.match(url, /^https:\/\/api\.telegram\.org\/file\/bot.+\/docs\/F1$/);
    return new Response(JSON.stringify(file), { status: 200 });
  }) as unknown as typeof fetch;
  const t = biz({ fetch: fakeFetch });
  await t.connect({ can_reply: true });
  const send = (n: number, from = t.OWNER) => t.bot.handleUpdate({ update_id: 90_000 + n, message: { message_id: 90_000 + n, date: 0,
    chat: { id: from, type: 'private', first_name: 'A' }, from: { id: from, is_bot: false, first_name: 'A' },
    document: { file_id: 'F1', file_unique_id: 'u1', file_name: 'orders-instagram.json', file_size: 999 } } } as any);
  await send(1);
  assert.match(t.lastText(), /Перенесено в CRM: 2 заказов, уже были: 0\. С пометкой ⚠️ «Проверить»: 2/);
  assert.equal((await t.store.get<any>('ord:1', 0)).track, '1234567890');
  await send(2);
  assert.match(t.lastText(), /Перенесено в CRM: 0 заказов, уже были: 2/);
  t.clear();
  await send(3, 555);
  assert.ok(!t.calls.some(c => c.method === 'sendMessage' && /Перенесено/.test(c.payload.text)), 'чужому нельзя');
});

test('зашифрованный перенос: открытый ключ воркера, перенос один раз', async () => {
  const { MemoryStore } = await import('../src/store.ts');
  const { sealKey, runSealedImport } = await import('../src/orders/sealed.ts');
  const store = new MemoryStore();
  const pub = await sealKey(store as any, 1000);
  assert.ok(pub.x && !('d' in pub), 'наружу только открытый ключ');
  assert.deepEqual(await sealKey(store as any, 2000), pub, 'ключ не меняется');
  // Шифруем так же, как scripts/seal.py
  const ALG = { name: 'ECDH', namedCurve: 'P-256' };
  const eph = await crypto.subtle.generateKey(ALG, true, ['deriveBits']) as CryptoKeyPair;
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: await crypto.subtle.importKey('jwk', pub, ALG, false, []) }, eph.privateKey, 256);
  const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('aliia-crm-seal') }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key,
    new TextEncoder().encode(JSON.stringify({ orders: [{ userId: -1, igChat: 'c', name: 'Клиент', status: 'shipped', createdAt: 5, items: [] }] }))));
  const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
  const { x, y, kty, crv } = await crypto.subtle.exportKey('jwk', eph.publicKey) as JsonWebKey;
  const sealed = JSON.stringify({ epk: { x, y, kty, crv }, iv: b64(iv), ct: b64(ct) });
  const msgs: string[] = [];
  assert.deepEqual(await runSealedImport(store as any, 3000, async t => msgs.push(t), sealed), { added: 1, skipped: 0, check: 1 });
  assert.equal(await runSealedImport(store as any, 4000, async t => msgs.push(t), sealed), null);
  assert.equal(msgs.length, 1);
  assert.equal(await runSealedImport(store as any, 4000, undefined, ''), null);
});

test('перенос из таблицы Алии: доход из таблицы, канал, без пометки проверки', async () => {
  const { MemoryStore } = await import('../src/store.ts');
  const { importOrders, income } = await import('../src/orders/crm.ts');
  const store = new MemoryStore();
  const r = await importOrders({ store, now: () => 1000 } as any, [
    { userId: -1, igChat: 'tbl:2026-12-01:1', name: 'Анна', status: 'shipped', createdAt: 5, items: [{ note: 'Костюм 3XL' }], incomeThb: 1730, channel: 'tg', note: 'Из таблицы Алии · Тг', check: [] } as any,
  ]);
  assert.deepEqual(r, { added: 1, skipped: 0, check: 0 });
  const o = await store.get<any>('ord:1', 1000);
  assert.equal(o.source, undefined);
  assert.equal(o.note, 'Из таблицы Алии · Тг');
  assert.equal(income(o, {}), 1730);
});

test('перенос 450 заказов укладывается в лимит D1 и чинит прерванный перенос', async () => {
  const { MemoryStore } = await import('../src/store.ts');
  const { importOrders } = await import('../src/orders/crm.ts');
  const store = new MemoryStore();
  const list = Array.from({ length: 450 }, (_, i) => ({ userId: -1, igChat: `tbl:${i}`, name: `К${i}`, status: 'shipped', createdAt: 1000 + i, items: [], check: [] }));
  // Как 18.12: первые заказы записались, а счётчик ord:seq — нет
  for (let i = 0; i < 3; i++) { await store.set(`ord:${i + 1}`, { id: i + 1, createdAt: 1000 + i }, 1e12); await store.set(`ord:imp:tbl:${i}:${1000 + i}`, i + 1, 1e12); }
  let calls = 0;
  const counted = new Proxy(store, { get(t, p) { const v = (t as any)[p]; return typeof v === 'function' ? (...a: any[]) => { calls++; return v.apply(t, a); } : v; } });
  const r = await importOrders({ store: counted, now: () => 5000 } as any, list as any);
  assert.deepEqual(r, { added: 450, skipped: 0, check: 0 });
  assert.ok(calls <= 6, `запросов к базе: ${calls}`);
  assert.equal(await store.get('ord:seq', 5000), 450);
  assert.equal((await store.get<any>('ord:450', 5000)).name, 'К449');
  const again = await importOrders({ store, now: () => 6000 } as any, list as any);
  assert.deepEqual(again, { added: 0, skipped: 450, check: 0 });
});
