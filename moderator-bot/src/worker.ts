// Cloudflare Workers: Телеграм присылает обновления вебхуком на /tg, отложенные задачи (капча, удаление
// уведомлений) выполняет cron раз в минуту. Бесплатного тарифа Workers + D1 хватает с запасом.
import { webhookCallback } from 'grammy';
import { createBot } from './bot.ts';
import { ALLOWED_UPDATES, COMMANDS } from './commands.ts';
import { loadConfig } from './config.ts';
import { D1Store, type D1Database } from './d1Store.ts';

export interface Env { DB: D1Database; GUARD_BOT_TOKEN?: string; [key: string]: unknown }

let cached: { token: string; secret: string; bot: ReturnType<typeof createBot>['bot']; runJobs: () => Promise<void>; handle: (r: Request) => Promise<Response> } | null = null;

/** Секрет вебхука выводится из токена: чужие запросы на /tg отклоняются, настраивать ничего не нужно */
async function secretFor(token: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('aliia-guard:' + token));
  return [...new Uint8Array(hash)].slice(0, 24).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function get(env: Env) {
  const token = env.GUARD_BOT_TOKEN?.trim();
  if (!token) throw new Error('Нет секрета GUARD_BOT_TOKEN в настройках воркера');
  if (cached?.token !== token) {
    const strEnv = Object.fromEntries(Object.entries(env).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
    const { bot, runJobs } = createBot({ config: loadConfig(strEnv), store: new D1Store(env.DB) });
    const secret = await secretFor(token);
    cached = { token, secret, bot, runJobs, handle: webhookCallback(bot, 'cloudflare-mod', { secretToken: secret }) };
  }
  return cached;
}

const text = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    let g;
    try {
      g = await get(env);
    } catch (err) {
      return text(`Бот не настроен: ${(err as Error).message}`, 500);
    }
    if (url.pathname === '/tg' && req.method === 'POST') return g.handle(req);
    if (url.pathname === '/status') {
      // Диагностика: куда Телеграм шлёт обновления и были ли ошибки. Без токена и секретов.
      try {
        const [me, info] = await Promise.all([g.bot.api.getMe(), g.bot.api.getWebhookInfo()]);
        const ok = info.url === `${url.origin}/tg`;
        return text([
          `Бот: @${me.username}`,
          `Вебхук: ${ok ? 'ведёт сюда ✅' : info.url ? 'ведёт в другое место ❌ (откройте /setup)' : 'не подключён ❌ (откройте /setup)'}`,
          `Типы обновлений: ${(info.allowed_updates ?? ['по умолчанию']).join(', ')}`,
          `В очереди: ${info.pending_update_count}`,
          info.last_error_message ? `Последняя ошибка: ${info.last_error_message} (${new Date((info.last_error_date ?? 0) * 1000).toISOString()})` : 'Ошибок доставки нет',
        ].join('\n'));
      } catch (err) {
        return text(`Ошибка: ${((err as { description?: string }).description ?? (err as Error).message).replaceAll(g.token, '***')}`, 500);
      }
    }
    if (url.pathname === '/setup') {
      // Подключить бота к этому адресу. Безопасно открывать повторно: вебхук всегда ведёт сюда же.
      try {
        const me = await g.bot.api.getMe();
        await g.bot.api.setWebhook(`${url.origin}/tg`, { secret_token: g.secret, allowed_updates: [...ALLOWED_UPDATES], drop_pending_updates: true });
        for (const c of COMMANDS) await g.bot.api.setMyCommands(c.commands, { scope: c.scope });
        return text(`Готово! @${me.username} подключён и охраняет группу.\nТеперь добавьте его в группу админом (права: удаление сообщений и блокировка участников).`);
      } catch (err) {
        const msg = (err as { description?: string }).description ?? (err as Error).message;
        const hint = /unauthorized|not found/i.test(msg)
          ? 'Телеграм не принял токен: проверьте, что в секрет GUARD_BOT_TOKEN вставлен актуальный токен от @BotFather целиком, и нажата кнопка Deploy.'
          : '';
        return text(`Не получилось подключить бота: ${msg.replaceAll(g.token, '***')}\n${hint}`, 500);
      }
    }
    return text('Aliia group guard работает.');
  },

  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    if (!env.GUARD_BOT_TOKEN?.trim()) return;
    ctx.waitUntil((await get(env)).runJobs());
  },
};
