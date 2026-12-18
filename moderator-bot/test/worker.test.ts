import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isActive } from '../src/worker.ts';

// Переезд на другой аккаунт Cloudflare: задачи по расписанию выполняет только воркер, куда ведёт вебхук
const fake = (origin: string | null, webhook: string | Error) => ({
  store: { get: async () => origin } as any,
  bot: { api: { getWebhookInfo: async () => { if (webhook instanceof Error) throw webhook; return { url: webhook }; } } },
});

test('задачи по расписанию: только у воркера, куда ведёт вебхук', async () => {
  assert.equal(await isActive(fake('https://old.workers.dev', 'https://old.workers.dev/tg')), true);
  assert.equal(await isActive(fake('https://old.workers.dev', 'https://new.workers.dev/tg')), false);
  assert.equal(await isActive(fake(null, 'https://new.workers.dev/tg')), false, 'новый воркер до /setup молчит');
  assert.equal(await isActive(fake('https://old.workers.dev', new Error('network'))), true, 'без связи с Телеграмом задачи не теряются');
});
