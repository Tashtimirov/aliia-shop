// CRM Алии: страница со всеми заказами и клиентами из бота. Живёт в том же воркере (/crm), данные в той же D1.
// Вход без пароля: Алия пишет боту /crm и получает одноразовую ссылку, которая открывает CRM на 30 дней.
import type { GuardStore } from '../store.ts';
import type { Order, Status } from './orders.ts';
import { STATUS_TITLES } from './orders.ts';
import { fmtRub, fmtThb } from './pricing.ts';

export interface CrmDeps { store: GuardStore; now: () => number; botToken: string; fetch?: typeof fetch }

const DAY = 24 * 3600_000;
export const SESSION_TTL = 30 * DAY;
export const LOGIN_TTL = 15 * 60_000;
const OPEN: Status[] = ['new', 'priced', 'paid_claimed', 'paid', 'bought'];

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const randomId = () => [...crypto.getRandomValues(new Uint8Array(18))].map(b => b.toString(16).padStart(2, '0')).join('');
const site = (url: string) => { try { return new URL(url).hostname.replace(/^www\d?\./, ''); } catch { return 'ссылка'; } };
const date = (ts: number) => new Date(ts + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' '); // время Бангкока
const clientKey = (o: Order) => String(o.userId);

function page(title: string, body: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>
body{font:15px/1.45 -apple-system,system-ui,sans-serif;margin:0;background:#f6f5f2;color:#222}
header{background:#222;color:#fff;padding:10px 16px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
header a{color:#fff;text-decoration:none;opacity:.85}header a.on{opacity:1;font-weight:600;border-bottom:2px solid #fff}
main{padding:14px 16px;max-width:1100px;margin:auto}h1{font-size:20px;margin:6px 0 12px}
.tabs a{display:inline-block;margin:0 6px 8px 0;padding:4px 10px;border-radius:14px;background:#e7e4dc;color:#222;text-decoration:none;font-size:13px}
.tabs a.on{background:#222;color:#fff}form.s{margin:0 0 12px}input,textarea{font:inherit;padding:6px 8px;border:1px solid #ccc;border-radius:6px}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:8px;overflow:hidden}
th,td{text-align:left;padding:8px;border-bottom:1px solid #eee;vertical-align:top}th{font-size:12px;color:#666;font-weight:500}
td a{color:#1a5fb4}.muted{color:#777;font-size:13px}.card{background:#fff;border-radius:8px;padding:12px 14px;margin:0 0 12px}
.photos img{max-width:180px;max-height:180px;border-radius:6px;margin:4px 6px 0 0}button{font:inherit;padding:6px 14px;border:0;border-radius:6px;background:#222;color:#fff}
.num{white-space:nowrap}@media(max-width:640px){.hide-m{display:none}}
</style></head><body>${body}</body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers } });
}

const nav = (on: string) => `<header><b>CRM Алии</b><a href="/crm" class="${on === 'orders' ? 'on' : ''}">Заказы</a><a href="/crm/clients" class="${on === 'clients' ? 'on' : ''}">Клиенты</a><a href="/crm/logout" style="margin-left:auto">Выйти</a></header>`;

function cookie(req: Request, name: string) {
  const m = (req.headers.get('cookie') ?? '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m?.[1];
}

async function allOrders(d: CrmDeps): Promise<Order[]> {
  const seq = (await d.store.get<number>('ord:seq', d.now())) ?? 0;
  const keys = Array.from({ length: seq }, (_, i) => `ord:${i + 1}`);
  const map = await d.store.getMany<Order>(keys, d.now());
  return [...map.values()].sort((a, b) => b.id - a.id);
}

const who = (o: Order) => `${esc(o.name)}${o.username ? ` <a href="https://t.me/${esc(o.username)}">@${esc(o.username)}</a>` : ''}`;
const itemsShort = (o: Order) => esc(o.items.map(i => (i.url ? site(i.url) : 'скриншот') + (i.note ? `: ${i.note}` : '')).join('; ').slice(0, 140));

function ordersPage(list: Order[], status: string, q: string) {
  const counts = new Map<string, number>();
  for (const o of list) counts.set(o.status, (counts.get(o.status) ?? 0) + 1);
  const openN = list.filter(o => OPEN.includes(o.status)).length;
  const tab = (key: string, title: string, n: number) => `<a href="/crm?status=${key}${q ? `&q=${encodeURIComponent(q)}` : ''}" class="${status === key ? 'on' : ''}">${title} · ${n}</a>`;
  const tabs = [tab('open', 'В работе', openN), tab('all', 'Все', list.length),
    ...(Object.keys(STATUS_TITLES) as Status[]).filter(s => counts.get(s)).map(s => tab(s, STATUS_TITLES[s], counts.get(s)!))].join('');
  const needle = q.toLowerCase();
  const shown = list.filter(o => (status === 'all' || (status === 'open' ? OPEN.includes(o.status) : o.status === status))
    && (!needle || JSON.stringify([o.id, o.name, o.username, o.items, o.track, o.note]).toLowerCase().includes(needle)));
  const sum = shown.reduce((s, o) => s + (o.rub ?? 0), 0);
  const rows = shown.map(o => `<tr><td class="num"><a href="/crm/o/${o.id}">№${o.id}</a><div class="muted">${date(o.createdAt)}</div></td>
<td>${who(o)}</td><td class="hide-m">${itemsShort(o)}${o.note ? `<div class="muted">📝 ${esc(o.note.slice(0, 80))}</div>` : ''}</td>
<td class="num">${o.rub ? fmtRub(o.rub) : '—'}</td><td>${STATUS_TITLES[o.status]}${o.track ? `<div class="muted">${esc(o.track)}</div>` : ''}</td></tr>`).join('');
  return page('Заказы', `${nav('orders')}<main><h1>Заказы</h1><div class="tabs">${tabs}</div>
<form class="s"><input type="hidden" name="status" value="${esc(status)}"><input name="q" value="${esc(q)}" placeholder="Поиск: имя, ник, товар, трек" style="width:min(100%,360px)"> <button>Найти</button></form>
${shown.length ? `<table><tr><th>Заказ</th><th>Клиент</th><th class="hide-m">Товары</th><th>Сумма</th><th>Статус</th></tr>${rows}</table>
<p class="muted">Показано ${shown.length}, на сумму ${fmtRub(sum)}. Статусы меняются кнопками в карточке заказа в Telegram.</p>` : '<p class="muted">Заказов нет.</p>'}</main>`);
}

function orderPage(o: Order) {
  const items = o.items.map((it, i) => `<li>${it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener">${esc(site(it.url))}</a>` : 'Товар со скриншота'}
${it.note ? ` — ${esc(it.note)}` : ''}${it.thb ? ` · ${fmtThb(it.thb)}` : ''}${it.photo ? `<div class="photos"><a href="/crm/photo?f=${encodeURIComponent(it.photo)}" target="_blank"><img src="/crm/photo?f=${encodeURIComponent(it.photo)}" alt="товар ${i + 1}"></a></div>` : ''}</li>`).join('');
  return page(`Заказ №${o.id}`, `${nav('orders')}<main><h1>Заказ №${o.id} · ${STATUS_TITLES[o.status]}</h1>
<div class="card">Клиент: ${who(o)} · <a href="/crm?status=all&q=${encodeURIComponent(o.username ?? o.name)}">все заказы клиента</a><br>
<span class="muted">Создан ${date(o.createdAt)}</span><br>Сумма: <b>${o.rub ? fmtRub(o.rub) : 'не указана'}</b>${o.thb ? ` (${fmtThb(o.thb)} по сайту)` : ''}${o.track ? `<br>Трек: <b>${esc(o.track)}</b>` : ''}</div>
<div class="card"><b>Товары</b><ol>${items}</ol></div>
<form class="card" method="post"><b>Заметка Алии</b> <span class="muted">(клиент её не видит)</span><br>
<textarea name="note" rows="3" style="width:100%;margin:6px 0">${esc(o.note ?? '')}</textarea><button>Сохранить</button></form>
<p><a href="/crm">← все заказы</a></p></main>`);
}

function clientsPage(list: Order[]) {
  const by = new Map<string, { name: string; username?: string; n: number; rub: number; last: number; open: number }>();
  for (const o of list) {
    const c = by.get(clientKey(o)) ?? { name: o.name, username: o.username, n: 0, rub: 0, last: 0, open: 0 };
    if (o.status !== 'cancelled') { c.n++; c.rub += o.rub ?? 0; }
    if (OPEN.includes(o.status)) c.open++;
    c.last = Math.max(c.last, o.createdAt);
    by.set(clientKey(o), c);
  }
  const rows = [...by.values()].sort((a, b) => b.last - a.last).map(c => `<tr><td>${esc(c.name)}${c.username ? ` <a href="https://t.me/${esc(c.username)}">@${esc(c.username)}</a>` : ''}</td>
<td class="num"><a href="/crm?status=all&q=${encodeURIComponent(c.username ?? c.name)}">${c.n}</a>${c.open ? ` <span class="muted">(${c.open} в работе)</span>` : ''}</td><td class="num">${fmtRub(c.rub)}</td><td class="num hide-m">${date(c.last).slice(0, 10)}</td></tr>`).join('');
  return page('Клиенты', `${nav('clients')}<main><h1>Клиенты · ${by.size}</h1>
${by.size ? `<table><tr><th>Клиент</th><th>Заказов</th><th>Сумма</th><th class="hide-m">Последний</th></tr>${rows}</table>` : '<p class="muted">Пока нет клиентов.</p>'}</main>`);
}

/** Обрабатывает /crm…; для остальных адресов возвращает null */
export async function handleCrm(req: Request, url: URL, d: CrmDeps): Promise<Response | null> {
  const path = url.pathname;
  if (path !== '/crm' && !path.startsWith('/crm/')) return null;
  const now = d.now();

  if (path === '/crm/login') {
    const t = url.searchParams.get('t') ?? '';
    const ok = /^[0-9a-f]{36}$/.test(t) && await d.store.get(`crm:t:${t}`, now);
    if (!ok) return page('CRM', '<main><h1>Ссылка устарела</h1><p>Напишите боту <b>/crm</b>, он пришлёт новую ссылку.</p></main>', 403);
    await d.store.del(`crm:t:${t}`);
    const sid = randomId();
    await d.store.set(`crm:s:${sid}`, ok, now + SESSION_TTL);
    return new Response(null, { status: 303, headers: { location: '/crm', 'set-cookie': `crm=${sid}; Path=/crm; Max-Age=${SESSION_TTL / 1000}; HttpOnly; Secure; SameSite=Lax` } });
  }
  const sid = cookie(req, 'crm');
  const session = sid && /^[0-9a-f]{36}$/.test(sid) ? await d.store.get(`crm:s:${sid}`, now) : null;
  if (path === '/crm/logout') {
    if (sid) await d.store.del(`crm:s:${sid}`);
    return page('CRM', '<main><h1>Вы вышли</h1><p>Чтобы войти снова, напишите боту <b>/crm</b>.</p></main>', 200, { 'set-cookie': 'crm=; Path=/crm; Max-Age=0' });
  }
  if (!session) return page('CRM', '<main><h1>CRM Алии</h1><p>Чтобы войти, напишите боту <b>/crm</b> в Telegram: он пришлёт ссылку для входа.</p></main>', 401);

  if (path === '/crm/photo') {
    // Фото товаров хранятся в Telegram: берём файл через Bot API, токен наружу не уходит
    const f = url.searchParams.get('f') ?? '';
    const doFetch = d.fetch ?? fetch;
    const info = await doFetch(`https://api.telegram.org/bot${d.botToken}/getFile?file_id=${encodeURIComponent(f)}`).then(r => r.json() as Promise<{ ok: boolean; result?: { file_path?: string } }>).catch(() => null);
    if (!info?.ok || !info.result?.file_path) return new Response('not found', { status: 404 });
    const file = await doFetch(`https://api.telegram.org/file/bot${d.botToken}/${info.result.file_path}`);
    return new Response(file.body, { headers: { 'content-type': file.headers.get('content-type') ?? 'image/jpeg', 'cache-control': 'private, max-age=86400' } });
  }
  if (path === '/crm/clients') return clientsPage(await allOrders(d));
  const m = path.match(/^\/crm\/o\/(\d+)$/);
  if (m) {
    const o = await d.store.get<Order>(`ord:${m[1]}`, now);
    if (!o) return page('CRM', `${nav('orders')}<main><h1>Заказ не найден</h1></main>`, 404);
    if (req.method === 'POST') {
      const form = new URLSearchParams(await req.text());
      o.note = (form.get('note') ?? '').trim().slice(0, 2000) || undefined;
      await d.store.set(`ord:${o.id}`, o, now + 400 * DAY);
      return new Response(null, { status: 303, headers: { location: `/crm/o/${o.id}` } });
    }
    return orderPage(o);
  }
  if (path === '/crm' || path === '/crm/') {
    return ordersPage(await allOrders(d), url.searchParams.get('status') || 'open', (url.searchParams.get('q') ?? '').trim());
  }
  return page('CRM', `${nav('orders')}<main><h1>Нет такой страницы</h1></main>`, 404);
}
