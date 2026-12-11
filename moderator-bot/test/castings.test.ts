import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judge, netThb } from '../src/castings/castings.ts';
import type { CastingFacts, CastingInput } from '../src/castings/analyze.ts';
import { biz, user } from './helpers.ts';

const ILDAR = 558904598;

const base: CastingFacts = {
  title: 'Реклама кондиционера (TVC)', kind: 'tvc', place: 'bangkok', location: 'Bangkok studio', dates: 'съёмка 12.01',
  budgetThb: 20000, inHand: false, usageThb: null, agencyFeePct: 20, taxPct: 5, usage: 'TVC, 1 год, Таиланд',
  travelPaid: null, agent: 'Poy', agency: 'Salsa Modeling', redFlags: [], summary: 'Реклама кондиционера, нужен клип до полудня.',
};

test('на руки: минус агент и налог, in hand без вычетов', () => {
  assert.equal(netThb(base), 15000);
  assert.equal(netThb({ ...base, budgetThb: 2000, inHand: true, agencyFeePct: null, taxPct: null }), 2000);
  assert.equal(netThb({ ...base, budgetThb: 25000, usageThb: 100000, agencyFeePct: 30, taxPct: null }), 87500);
  assert.equal(netThb({ ...base, budgetThb: null }), null);
});

test('решение: пороги, дальние места, флаги', () => {
  assert.equal(judge(base).verdict, 'good');
  assert.equal(judge({ ...base, budgetThb: 2000, inHand: true }).verdict, 'low', 'массовка в Бангкоке не выгодна');
  assert.equal(judge({ ...base, place: 'pattaya', budgetThb: 3500, inHand: true }).verdict, 'good');
  assert.equal(judge({ ...base, place: 'far', travelPaid: null }).verdict, 'low', 'Пхукет без оплаты дороги');
  assert.equal(judge({ ...base, place: 'far', travelPaid: true }).verdict, 'good');
  assert.equal(judge({ ...base, place: 'abroad' }).verdict, 'suspicious');
  assert.equal(judge({ ...base, redFlags: ['просят оплатить фотопробы'] }).verdict, 'suspicious');
  assert.equal(judge({ ...base, budgetThb: null }).verdict, 'unknown');
});

function setup(facts: CastingFacts | null = base) {
  const inputs: CastingInput[] = [];
  const t = biz({ config: { trustedIds: [ILDAR] }, analyzeCasting: async i => { inputs.push(i); return facts; } });
  let uid = 70_000;
  const pm = (from: number, text: string, extra: any = {}) => t.bot.handleUpdate({ update_id: ++uid,
    message: { message_id: uid, date: 0, chat: { id: from, type: 'private', first_name: 'x' }, from: user(from), text, ...extra } } as any);
  const photo = (from: number, caption?: string) => t.bot.handleUpdate({ update_id: ++uid,
    message: { message_id: uid, date: 0, chat: { id: from, type: 'private', first_name: 'x' }, from: user(from),
      photo: [{ file_id: 'shot', width: 9, height: 9, file_unique_id: 's' }], caption } } as any);
  const cb = (from: number, data: string) => t.bot.handleUpdate({ update_id: ++uid,
    callback_query: { id: String(uid), from: user(from), chat_instance: 'c', data,
      message: { message_id: 1, date: 0, chat: { id: from, type: 'private', first_name: 'x' } } } } as any);
  const to = (chat: number) => t.calls.filter(c => c.method === 'sendMessage' && c.payload.chat_id === chat).map(c => c.payload);
  const cmd = (from: number, c: string) => pm(from, c, { entities: [{ type: 'bot_command', offset: 0, length: c.length }] });
  return { ...t, inputs, pm, photo, cb, to, cmd };
}

const AD = 'Job : Air conditioner. Casting clip before noon. Shooting 12 January. Budget: 20,000 THB per role (-20% modeling fee, -5% tax) = 15,200 THB';

test('Алия пересылает текст кастинга: карточка Ильдару, «Показать Алие» отправляет ей', async () => {
  const t = setup();
  await t.connect({ can_reply: true }); // Алия подключила бота
  await t.pm(t.OWNER, AD);
  assert.equal(t.inputs[0].text, AD);
  const card = t.to(ILDAR).at(-1);
  assert.match(card.text, /Кастинг №1: Реклама кондиционера[\s\S]*Выгодно[\s\S]*на руки 15 000 ฿[\s\S]*Salsa Modeling/);
  assert.match(t.to(t.OWNER).at(-1).text, /Карточка ушла Ильдару/);
  assert.ok(!t.to(t.OWNER).some(p => /Ваш заказ|размер, цвет/.test(p.text)), 'не попало в заказы');

  t.clear();
  await t.cb(ILDAR, 'cast:show:1');
  assert.match(t.to(t.OWNER).at(-1).text, /Предложение о съёмке: Реклама кондиционера[\s\S]*На руки около 15 000 ฿/);
  await t.cb(ILDAR, 'cast:show:1');
  assert.equal(t.to(t.OWNER).length, 1, 'второй раз не отправляет');

  await t.cmd(ILDAR, '/castings');
  assert.match(t.to(ILDAR).at(-1).text, /№1 ✅ Выгодно[\s\S]*показано Алие[\s\S]*Salsa Modeling — 1/);
});

test('скриншот в режиме /casting, подозрительное предложение', async () => {
  const t = setup({ ...base, title: 'Съёмка на вилле', budgetThb: null, redFlags: ['бесплатная съёмка с вечеринкой'] });
  await t.cmd(ILDAR, '/casting');
  assert.match(t.to(ILDAR).at(-1).text, /Пороги «выгодно»/);
  await t.photo(ILDAR);
  assert.equal(t.inputs[0].image?.data, 'aW1n');
  assert.ok(t.did('sendPhoto', p => p.chat_id === ILDAR && p.photo === 'shot'));
  assert.match(t.to(ILDAR).at(-1).text, /Подозрительно[\s\S]*бесплатная съёмка с вечеринкой/);
  await t.cb(ILDAR, 'cast:no:1');
  assert.ok(t.did('editMessageReplyMarkup'));
});

test('клиенты и обычные сообщения Алии не считаются кастингами', async () => {
  const t = setup();
  await t.connect({ can_reply: true });
  await t.pm(777, AD); // клиент прислал что-то похожее: это заказ, а не кастинг
  assert.equal(t.inputs.length, 0);
  await t.pm(t.OWNER, 'Привет, как дела?');
  assert.equal(t.inputs.length, 0);
});
