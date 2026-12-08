import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { D1Store, type D1Database } from '../src/d1Store.ts';

// Простая имитация D1 поверх SQLite из Node: проверяем, что SQL хранилища рабочий
function fakeD1(): D1Database {
  const db = new DatabaseSync(':memory:');
  const stmt = (sql: string, args: unknown[] = []): any => ({
    bind: (...v: unknown[]) => stmt(sql, v),
    first: async () => db.prepare(sql).get(...(args as any[])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as any[])) }),
    run: async () => db.prepare(sql).run(...(args as any[])),
    _exec: () => (/^\s*(select|delete .* returning)/i.test(sql) ? { results: db.prepare(sql).all(...(args as any[])) } : db.prepare(sql).run(...(args as any[]))),
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map(s => s._exec()), exec: async (sql: string) => db.exec(sql) };
}

test('D1Store: счётчики, ключи с истечением, задачи', async () => {
  const s = new D1Store(fakeD1());
  assert.equal(await s.hit('f', 1000, 10_000), 1);
  assert.equal(await s.hit('f', 2000, 10_000), 2);
  assert.equal(await s.hit('f', 20_000, 10_000), 1);
  await s.resetHits('f');
  assert.equal(await s.hit('f', 21_000, 10_000), 1);

  await s.set('pending:1', { answer: '🍌' }, 5000);
  assert.deepEqual(await s.get('pending:1', 4000), { answer: '🍌' });
  assert.equal(await s.get('pending:1', 6000), null);
  await s.set('x', 3, 9999);
  await s.del('x');
  assert.equal(await s.get('x', 0), null);

  await s.addJob(100, 'delete', { chatId: -1, messageId: 5 });
  await s.addJob(500, 'captcha', { chatId: -1, userId: 7 });
  assert.deepEqual((await s.takeDueJobs(200)).map(j => j.kind), ['delete']);
  assert.deepEqual(await s.takeDueJobs(200), []);
  assert.deepEqual((await s.takeDueJobs(600)).map(j => j.data), [{ chatId: -1, userId: 7 }]);
  await s.cleanup(10 * 24 * 3600_000);
});
