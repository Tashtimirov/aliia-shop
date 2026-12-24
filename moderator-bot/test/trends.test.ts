import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Think } from '../src/assistant/brain.ts';
import { describeInput, parsePriceNote, topicsIn, weekOf, withBenefit, type TrendsInput } from '../src/content/trends.ts';
import { ALIIA, biz, CLIENT, setup } from './helpers.ts';

const ILDAR = 558904598;
const CMD = (len: number) => ({ entities: [{ type: 'bot_command', offset: 0, length: len }] });
const T0 = 1_700_000_000_000; // вторник, 14.11.2023

test('темы в тексте: бренды и вещи, без ложных срабатываний', () => {
  assert.deepEqual(topicsIn('Хочу пуховик Uniqlo и флиску').sort(), ['fleece', 'puffer', 'uniqlo']);
  assert.deepEqual(topicsIn('есть лабубу?'), ['labubu']);
  assert.deepEqual(topicsIn('А с Зары можно заказать?'), ['zara']);
  assert.deepEqual(topicsIn('Назарова Анна, парковка у дома'), []);
  assert.deepEqual(topicsIn('https://www.uniqlo.com/th/en/products/E470067-000 размер M'), ['uniqlo']);
});

test('неделя по Бангкоку начинается с понедельника', () => {
  assert.equal(weekOf(Date.parse('2026-12-21T03:00:00Z')), '2026-12-21'); // понедельник
  assert.equal(weekOf(Date.parse('2026-12-27T16:59:00Z')), '2026-12-21'); // воскресенье 23:59 в Бангкоке
  assert.equal(weekOf(Date.parse('2026-12-27T17:00:00Z')), '2026-12-28'); // уже понедельник в Бангкоке
});

test('запись цены и выгода по формуле заказов', () => {
  const n = parsePriceNote('Пуховик PUFFTECH; 1 790 бат; 8 990 ₽; POIZON', 1)!;
  assert.deepEqual({ name: n.name, thb: n.thb, rubRu: n.rubRu, where: n.where }, { name: 'Пуховик PUFFTECH', thb: 1790, rubRu: 8990, where: 'POIZON' });
  const p = withBenefit(n); // 1790 × 3 = 5370 + 30 % = 6981 → 6990 ₽
  assert.equal(p.aliiaRub, 6990);
  assert.equal(p.benefitPct, 22);
  // Дешёвая флиска упирается в минимум комиссии 1300 ₽ и проигрывает
  const fleece = withBenefit(parsePriceNote('Флиска; 990; 1950', 1)!);
  assert.equal(fleece.aliiaRub, 4270);
  assert.ok(fleece.benefitPct < 0);
  assert.equal(parsePriceNote('просто текст', 1), null);
  assert.equal(parsePriceNote('Флиска; дорого; 1950', 1), null);
});

test('/trends: только для доверенных, цены, подборка через очередь', async () => {
  const seen: TrendsInput[] = [];
  const t = setup({ config: { trustedIds: [ILDAR] }, digest: async x => { seen.push(x); return 'Выгодно привезти: пуховики.'; } });
  // Алия (не в TRUSTED_IDS) пока не видит команду
  await t.pm(ALIIA, '/trends', CMD(7));
  assert.equal(t.calls.filter(c => c.method === 'sendMessage').length, 0);

  await t.pm(ILDAR, '/trends цена Пуховик PUFFTECH; 1790; 8990; POIZON', CMD(7));
  assert.match(t.lastText(), /6 ?990 ₽|6990 ₽/);
  assert.match(t.lastText(), /22 %/);
  await t.pm(ILDAR, '/trends цена Флиска; 990; 1950; TokyoLook', CMD(7));
  assert.match(t.lastText(), /только в комплект/);
  await t.pm(ILDAR, '/trends цены', CMD(7));
  assert.match(t.lastText(), /1\. Пуховик PUFFTECH/);
  await t.pm(ILDAR, '/trends убрать 2', CMD(7));
  assert.match(t.lastText(), /Удалил: Флиска/);

  await t.pm(ILDAR, '/trends', CMD(7));
  assert.match(t.lastText(), /Собираю подборку/);
  assert.equal(seen.length, 0); // Claude не зовём из обработчика Телеграма (лимит 10 с)
  t.clear();
  await t.tick(60_000);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].prices.length, 1);
  assert.equal(seen[0].prices[0].aliiaRub, 6990);
  assert.ok(t.did('sendMessage', p => p.chat_id === ILDAR && /Подборка недели/.test(p.text) && /пуховики/.test(p.text)));
  assert.match(describeInput(seen[0]), /Пуховик PUFFTECH: 1790 бат → 6990 ₽ у Алии; в России 8990 ₽ \(POIZON\); выгода 22 %/);
});

test('воскресенье 17:00 по Бангкоку: подборка только доверенным, один раз', async () => {
  let n = 0;
  const t = setup({ config: { trustedIds: [ILDAR] }, digest: async () => { n++; return 'Подборка'; } });
  // От вторника 14.11.2023 до воскресенья 19.11 10:00 UTC
  const toSunday = Date.parse('2023-11-19T10:00:00Z') - T0;
  await t.tick(toSunday);
  assert.equal(n, 1);
  assert.ok(t.did('sendMessage', p => p.chat_id === ILDAR && /Подборка недели/.test(p.text)));
  assert.ok(!t.did('sendMessage', p => p.chat_id === ALIIA));
  await t.tick(60_000);
  assert.equal(n, 1);
});

test('TRENDS_TO=off: по воскресеньям не присылает, но по команде можно', async () => {
  let n = 0;
  const t = setup({ config: { trustedIds: [ILDAR], trendsTo: 'off' }, digest: async () => { n++; return 'Подборка'; } });
  await t.tick(Date.parse('2023-11-19T10:00:00Z') - T0);
  assert.equal(n, 0);
});

test('спрос: темы заказов и сообщений клиентов в личке, без текста', async () => {
  const seen: TrendsInput[] = [];
  const think: Think = async () => ({ action: 'handoff', reply: 'Сейчас посмотрю 🙌', reason: 'заказ' });
  const t = biz({ think, config: { trustedIds: [ILDAR], assistantMode: 'draft' }, digest: async x => { seen.push(x); return 'ok'; } });
  await t.connect({ can_reply: true });
  await t.dm(CLIENT, 'Здравствуйте! Есть пуховик Uniqlo в M?');
  await t.dm(CLIENT, 'И лабубу ещё хочу');
  await t.dm(t.OWNER, 'Есть, сейчас пришлю'); // ответ Алии не считается
  // Заказ в CRM
  await t.store.set('ord:seq', 1, T0 + 400 * 86_400_000);
  await t.store.set('ord:1', { id: 1, userId: CLIENT, name: 'Клиент', status: 'paid', createdAt: T0 - 3 * 86_400_000,
    items: [{ url: 'https://www.uniqlo.com/th/en/products/E1', note: 'флиска, M' }] }, T0 + 400 * 86_400_000);
  await t.pm(ILDAR, '/trends', CMD(7));
  await t.tick(60_000);
  const x = seen[0];
  assert.deepEqual(x.mentions.week, { puffer: 1, uniqlo: 1, labubu: 1 });
  assert.deepEqual(x.orders.week, { uniqlo: 1, fleece: 1 });
  assert.equal(x.orders.weekTotal, 1);
  // Хранятся только счётчики
  const raw = JSON.stringify(await t.store.get(`tr:m:${weekOf(T0)}`, T0 + 60_000));
  assert.ok(!/Здравствуйте|лабубу/i.test(raw));
});
