import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchInsights, kindOf } from '../src/content/igContent.ts';
import { ALIIA, setup } from './helpers.ts';

const CMD = { entities: [{ type: 'bot_command', offset: 0, length: 8 }] };

const IG = { accountId: '17841', token: 'tok', appSecret: 's', verifyToken: 'v', apiBase: 'https://graph.test/v27.0' };
const T0 = new Date(1_700_000_000_000).toISOString();

/** Фейковый Graph API: лента, сторис и статистика; считает запросы */
function graph() {
  const urls: string[] = [];
  const feed = [
    { id: 'p1', caption: 'Флисовые брюки Uniqlo снова в наличии', media_type: 'IMAGE', media_product_type: 'FEED', permalink: 'https://instagram.com/p/p1', timestamp: T0, like_count: 40, comments_count: 3 },
    { id: 'r1', caption: 'Распаковка заказа', media_type: 'VIDEO', media_product_type: 'REELS', permalink: 'https://instagram.com/reel/r1', timestamp: T0 },
  ];
  let stories = [{ id: 's1', media_type: 'IMAGE', timestamp: T0 }];
  const insights: Record<string, Record<string, number>> = {
    p1: { views: 900, reach: 700, likes: 40, comments: 3, saved: 12, shares: 5 },
    r1: { views: 5200, reach: 4100, likes: 210, saved: 30 },
    s1: { views: 350, reach: 300, replies: 4, profile_visits: 9 },
  };
  const f = (async (input: string | URL) => {
    const u = new URL(String(input));
    urls.push(u.pathname + u.search);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (u.pathname.endsWith('/17841/media')) return json({ data: feed });
    if (u.pathname.endsWith('/17841/stories')) return json({ data: stories });
    const m = u.pathname.match(/\/(\w+)\/insights$/);
    if (m) {
      const metrics = u.searchParams.get('metric')!.split(',');
      // Как у Meta: недоступная метрика роняет весь запрос
      if (m[1] === 's1' && metrics.length > 1) return json({ error: { message: '(#10) Not enough viewers', code: 10 } }, 400);
      const vals = insights[m[1]] ?? {};
      return json({ data: metrics.filter(x => x in vals).map(name => ({ name, values: [{ value: vals[name] }] })) });
    }
    return json({ error: { message: 'unknown' } }, 404);
  }) as typeof fetch;
  return { f, urls, setStories: (s: typeof stories) => { stories = s; } };
}

test('тип публикации по полям Meta', () => {
  assert.equal(kindOf({ media_product_type: 'REELS', media_type: 'VIDEO' }), 'reel');
  assert.equal(kindOf({ media_product_type: 'FEED', media_type: 'CAROUSEL_ALBUM' }), 'carousel');
  assert.equal(kindOf({ media_product_type: 'STORY' }), 'story');
  assert.equal(kindOf({ media_type: 'IMAGE' }), 'post');
});

test('статистика сторис: если Meta отказала на весь список, берём метрики по одной', async () => {
  const g = graph();
  const m = await fetchInsights(IG, { id: 's1', kind: 'story', caption: '', timestamp: T0 }, g.f);
  assert.equal(m.views, 350);
  assert.equal(m.replies, 4);
});

test('сбор раз в час: новые публикации, статистика, /content', async () => {
  const g = graph();
  const t = setup({ fetch: g.f, config: { trustedIds: [ALIIA], instagram: IG } });
  await t.tick(1000);
  const first = g.urls.length;
  assert.ok(g.urls.some(u => u.includes('/p1/insights')), 'запросил статистику поста');
  assert.ok(g.urls.some(u => u.includes('/s1/insights')), 'и сторис');

  await t.tick(60_000);
  assert.equal(g.urls.length, first, 'через минуту в Instagram не ходит');

  await t.pm(ALIIA, '/content', CMD);
  const text = t.lastText();
  assert.match(text, /Рилс .*Распаковка/);
  assert.match(text, /👁 5200/);
  assert.match(text, /Сторис/);
  assert.match(text, /ответы 4/);

  // Через час: сторис обновляется, пост (обновлён <6 ч назад) — нет
  g.urls.length = 0;
  await t.tick(3600_000);
  assert.ok(g.urls.some(u => u.includes('/s1/insights')));
  assert.ok(!g.urls.some(u => u.includes('/p1/insights')));

  // Сторис пропала из Instagram, но её цифры остались у бота
  g.setStories([]);
  await t.tick(3600_000);
  await t.pm(ALIIA, '/content', CMD);
  assert.match(t.lastText(), /ответы 4/);
});

test('ошибка доступа видна в /content, посторонним команда не отвечает', async () => {
  const f = (async () => new Response(JSON.stringify({ error: { message: 'Missing permission instagram_manage_insights', code: 200 } }), { status: 403 })) as typeof fetch;
  const t = setup({ fetch: f, config: { trustedIds: [ALIIA], instagram: IG } });
  await t.tick(1000);
  await t.pm(ALIIA, '/content', CMD);
  assert.match(t.lastText(), /Последняя ошибка Instagram: .*instagram_manage_insights/);
  t.clear();
  await t.pm(555, '/content', CMD);
  assert.equal(t.calls.length, 0);
});

test('разборы: пост через сутки, сторис вечером одним сообщением, только Ильдару', async () => {
  const g = graph();
  const ILDAR = 777;
  const seen: string[][] = [];
  const review = async (items: { id: string }[]) => { seen.push(items.map(i => i.id)); return 'Хорошо зашло, добавь цену в рублях 🙌'; };
  const t = setup({ fetch: g.f, review, config: { trustedIds: [ILDAR], instagram: IG } });
  await t.tick(1000);
  assert.equal(seen.length, 0, 'сразу после выхода не разбирает');

  // Часы идут: в 21:00 по Бангкоку приходит разбор сторис за день
  for (let h = 0; h < 17; h++) await t.tick(3600_000);
  assert.deepEqual(seen, [['s1']]);
  assert.ok(t.did('sendMessage', p => p.chat_id === ILDAR && /Разбор сторис за день/.test(p.text)));
  assert.ok(!t.did('sendMessage', p => p.chat_id !== ILDAR && /Разбор/.test(p.text)), 'Алие не приходит');

  // Через сутки после выхода — пост и рилс, каждый отдельно и один раз
  for (let h = 0; h < 10; h++) await t.tick(3600_000);
  assert.deepEqual(seen.slice(1).map(x => x[0]).sort(), ['p1', 'r1']);
  assert.ok(t.did('sendMessage', p => p.chat_id === ILDAR && /Разбор: рилс «Распаковка/.test(p.text) && /цену в рублях/.test(p.text)));
  for (let h = 0; h < 5; h++) await t.tick(3600_000);
  assert.equal(seen.length, 3, 'повторно не разбирает');
});

test('«/content разбор» разбирает последнюю публикацию сразу и только спросившему', async () => {
  const g = graph();
  const seen: string[] = [];
  const review = async (items: { id: string }[]) => { seen.push(items[0].id); return 'Совет'; };
  const t = setup({ fetch: g.f, review, config: { trustedIds: [ALIIA], instagram: IG, contentReviewTo: 'off' } });
  await t.tick(1000);
  await t.pm(ALIIA, '/content разбор', CMD);
  assert.equal(seen.length, 0, 'сразу не думает: Телеграм ждёт ответа не дольше 10 с');
  assert.match(t.lastText(), /пришлю через 1–2 минуты/);
  await t.pm(ALIIA, '/content разбор', CMD); // повтор не ставит вторую задачу
  await t.tick(60_000);
  assert.equal(seen.length, 1);
  assert.match(t.lastText(), /Совет/);
  await t.tick(60_000);
  assert.equal(seen.length, 1);
});

test('контент-план: в воскресенье в 18:00 по Бангкоку раз в неделю, /plan — по запросу', async () => {
  const g = graph();
  const ILDAR = 777;
  const calls: string[] = [];
  const plan = async (items: { id: string }[], today: string) => { calls.push(`${today}:${items.length}`); return 'Пн — Рилс: примерка флиса Uniqlo'; };
  const t = setup({ fetch: g.f, plan, config: { trustedIds: [ILDAR], instagram: IG } });
  // Старт: вторник 14.11.2023 22:13 UTC. Ближайшее воскресенье 11:00 UTC — 19.11
  for (let h = 0; h < 24 * 6; h++) await t.tick(3600_000);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^2023-11-19:3$/);
  assert.ok(t.did('sendMessage', p => p.chat_id === ILDAR && /Контент-план на неделю/.test(p.text) && /примерка флиса/.test(p.text)));

  await t.pm(ILDAR, '/plan', { entities: [{ type: 'bot_command', offset: 0, length: 5 }] });
  assert.equal(calls.length, 1);
  await t.tick(60_000);
  assert.equal(calls.length, 2);
});

test('«/content обновить»: сразу ответ, через минуту свежая сводка', async () => {
  const g = graph();
  const t = setup({ fetch: g.f, config: { trustedIds: [ALIIA], instagram: IG } });
  await t.pm(ALIIA, '/content обновить', CMD);
  assert.equal(g.urls.length, 0, 'в Instagram из обработчика команды не ходит');
  assert.match(t.lastText(), /Обновляю/);
  await t.tick(60_000);
  assert.match(t.lastText(), /Последние публикации/);
  assert.match(t.lastText(), /👁 5200/);
});
