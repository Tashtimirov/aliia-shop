// Cloudflare Workers: Телеграм присылает обновления вебхуком на /tg, отложенные задачи (капча, удаление
// уведомлений) выполняет cron раз в минуту. Бесплатного тарифа Workers + D1 хватает с запасом.
import { webhookCallback } from 'grammy';
import { createBot } from './bot.ts';
import { ALLOWED_UPDATES, COMMANDS } from './commands.ts';
import { loadConfig } from './config.ts';
import { D1Store, type D1Database } from './d1Store.ts';
import { fetchOwnAvatar, parseComments, parseWebhook, subscribe, verifyChallenge, verifySignature } from './instagram.ts';
import { PRIVACY_HTML } from './privacy.ts';
import { handleCrm } from './orders/crm.ts';

export interface Env { DB: D1Database; GUARD_BOT_TOKEN?: string; [key: string]: unknown }

type Created = ReturnType<typeof createBot>;
let cached: { token: string; store: D1Store; origin?: string; orders: Created['orders']; secret: string; bot: Created['bot']; runJobs: Created['runJobs']; handleInstagram: Created['handleInstagram']; handleComments: Created['handleComments']; config: ReturnType<typeof loadConfig>; handle: (r: Request) => Promise<Response> } | null = null;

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
    const config = loadConfig(strEnv);
    const store = new D1Store(env.DB);
    const { bot, runJobs, handleInstagram, handleComments, orders } = createBot({ config, store });
    const secret = await secretFor(token);
    cached = { token, store, orders, secret, bot, runJobs, handleInstagram, handleComments, config, handle: webhookCallback(bot, 'cloudflare-mod', { secretToken: secret }) };
  }
  return cached;
}

/** Этот воркер главный, если вебхук Телеграма ведёт на его адрес (адрес запоминается при /setup и при каждом /tg) */
export async function isActive(g: { store: D1Store; bot: { api: { getWebhookInfo(): Promise<{ url?: string }> } } }) {
  const origin = await g.store.get<string>('crm:origin', Date.now());
  if (!origin) return false;
  try {
    return (await g.bot.api.getWebhookInfo()).url === `${origin}/tg`;
  } catch {
    return true; // Телеграм недоступен: лучше выполнить задачи, чем молча их пропустить
  }
}

const text = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export default {
  async fetch(req: Request, env: Env, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(req.url);
    // Политика конфиденциальности и удаление данных: ссылки на них требует Meta для публикации приложения
    if (url.pathname === '/privacy' || url.pathname === '/data-deletion') {
      return new Response(PRIVACY_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    let g;
    try {
      g = await get(env);
    } catch (err) {
      return text(`Бот не настроен: ${(err as Error).message}`, 500);
    }
    if (url.pathname === '/tg' && req.method === 'POST') {
      // Запоминаем адрес воркера, чтобы бот мог прислать Алие ссылку на CRM
      if (g.origin !== url.origin) { g.origin = url.origin; await g.store.set('crm:origin', url.origin, Date.now() + 3650 * 24 * 3600_000); }
      return g.handle(req);
    }
    // Картинки для Instagram (таблицы размеров): Meta забирает их по ссылке. Адрес случайный, файл берём из Telegram
    const media = url.pathname.match(/^\/m\/([0-9a-f]{32})\.jpg$/);
    if (media) {
      const fileId = await g.store.get<string>(`media:${media[1]}`, Date.now());
      if (!fileId) return text('not found', 404);
      const info = await fetch(`https://api.telegram.org/bot${g.token}/getFile?file_id=${encodeURIComponent(fileId)}`).then(r => r.json() as Promise<{ ok: boolean; result?: { file_path?: string } }>).catch(() => null);
      if (!info?.ok || !info.result?.file_path) return text('not found', 404);
      const file = await fetch(`https://api.telegram.org/file/bot${g.token}/${info.result.file_path}`);
      return new Response(file.body, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' } });
    }
    const crm = await handleCrm(req, url, {
      store: g.store, now: Date.now, botToken: g.token, actions: g.orders,
      pricing: g.config.orderPricing, realRate: g.config.realRate, goalThb: g.config.goalThb,
      avatarUrl: g.config.instagram ? () => fetchOwnAvatar(g.config.instagram!) : undefined,
    });
    if (crm) return crm;
    if (url.pathname === '/ig') {
      // Вебхук Instagram. Пока нет секретов Instagram, отвечает 404 и ничего не делает.
      const ig = g.config.instagram;
      if (!ig) return text('Instagram не настроен', 404);
      if (req.method === 'GET') {
        const challenge = verifyChallenge(url, ig.verifyToken);
        return challenge ? text(challenge) : text('forbidden', 403);
      }
      const body = await req.text();
      if (!await verifySignature(body, req.headers.get('x-hub-signature-256'), ig.appSecret)) return text('bad signature', 403);
      let json: unknown;
      try { json = JSON.parse(body); } catch { return text('bad json', 400); }
      // Meta ждёт ответа быстро, а Claude думает несколько секунд: обрабатываем после ответа
      const work = Promise.all([g.handleInstagram(parseWebhook(json)), g.handleComments(parseComments(json))]).catch(err => console.log('Instagram: ошибка', (err as Error).message));
      if (ctx) ctx.waitUntil(work); else await work;
      return text('ok');
    }
    if (url.pathname === '/ig/subscribe') {
      // Подписать аккаунт на сообщения. Защищено тем же verify token, что и вебхук.
      const ig = g.config.instagram;
      if (!ig || url.searchParams.get('key') !== ig.verifyToken) return text('forbidden', 403);
      return text(`Ответ Meta: ${(await subscribe(ig)).replaceAll(ig.token, '***')}`);
    }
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
        g.origin = url.origin;
        await g.store.set('crm:origin', url.origin, Date.now() + 3650 * 24 * 3600_000);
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
    const g = await get(env);
    ctx.waitUntil((async () => {
      // Задачи по расписанию выполняет только тот воркер, куда Телеграм шлёт обновления.
      // Так при переезде на другой аккаунт Cloudflare две копии бота не делают одно и то же дважды.
      if (!await isActive(g)) return;
      await g.runJobs();
    })());
  },
};
