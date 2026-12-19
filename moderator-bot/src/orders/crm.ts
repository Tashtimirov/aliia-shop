// CRM Алии — приложение для телефона (PWA): ставится на экран «Домой» и открывается как своё приложение.
// Живёт в том же воркере (/crm), данные — заказы бота в той же D1. Вход по коду, который бот присылает в Telegram.
import type { GuardStore } from '../store.ts';
import { ICON_180, ICON_192, ICON_512 } from './icons.ts';
import type { Order, Status } from './orders.ts';
import { STATUS_TITLES } from './orders.ts';
import { sealKey } from './sealed.ts';
import { DEFAULT_PRICING, fmtRub, fmtThb, type Pricing } from './pricing.ts';

export interface CrmActions {
  run(id: number, action: string, value?: string): Promise<string | null>;
  notifyAdmins(text: string): Promise<number>;
  /** Можно ли этому человеку в CRM (вход кнопкой из Telegram) */
  canEnter?(userId: number): Promise<boolean>;
}
export interface CrmDeps {
  store: GuardStore; now: () => number; botToken: string; fetch?: typeof fetch;
  actions?: CrmActions;
  pricing?: Pricing;
  /** Реальный курс обмена ₽ за бат, для оценки дохода Алии (по умолчанию 2,7) */
  realRate?: number;
  /** Цель дохода в месяц, бат */
  goalThb?: number;
  /** Адрес текущей аватарки @aliia.buyer (официальный Instagram API): она становится иконкой приложения */
  avatarUrl?: () => Promise<string | undefined>;
}

const DAY = 24 * 3600_000;
export const SESSION_TTL = 180 * DAY;
export const LOGIN_TTL = 15 * 60_000;
const CODE_TTL = 10 * 60_000;
const OPEN: Status[] = ['new', 'priced', 'paid_claimed', 'paid', 'bought'];
const EARNED: Status[] = ['paid', 'bought', 'shipped'];
const TZ = 7 * 3600_000; // Бангкок
const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const randomId = () => [...crypto.getRandomValues(new Uint8Array(18))].map(b => b.toString(16).padStart(2, '0')).join('');
const site = (url: string) => { try { return new URL(url).hostname.replace(/^www\d?\./, ''); } catch { return 'ссылка'; } };
const local = (ts: number) => new Date(ts + TZ);
const date = (ts: number) => local(ts).toISOString().slice(0, 16).replace('T', ' ').slice(5).replace('-', '.').replace(/^(\d\d)\.(\d\d)/, '$2.$1');
const ago = (ms: number) => ms < 3600_000 ? `${Math.max(1, Math.round(ms / 60_000))} мин` : ms < 2 * DAY ? `${Math.round(ms / 3600_000)} ч` : `${Math.round(ms / DAY)} дн`;
const thb = (n: number) => `${Math.round(n).toLocaleString('ru-RU')} ฿`;
const plural = (n: number, a: string, b: string, c: string) => { const m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c; };

/** Что Алие нужно сделать с заказом в этом статусе */
const TODO: Partial<Record<Status, string>> = {
  new: 'Проверить наличие и указать сумму', paid_claimed: 'Проверить оплату', paid: 'Выкупить', bought: 'Отправить и указать трек',
};

const lastChange = (o: Order) => o.history?.at(-1)?.at ?? o.createdAt;
const paidAt = (o: Order) => o.history?.find(h => h.status === 'paid')?.at ?? o.createdAt;

// ---------- Оформление ----------

const CSS = `:root{--bg:#f6f5f2;--card:#fff;--ink:#1f1f1f;--muted:#76736b;--line:#ebe8e1;--acc:#1f1f1f;--blue:#1a5fb4;--warn:#b54708;--ok:#2b7a3d}
*{box-sizing:border-box}body{font:15px/1.45 -apple-system,system-ui,sans-serif;margin:0;background:var(--bg);color:var(--ink);padding-bottom:calc(64px + env(safe-area-inset-bottom))}
header{position:sticky;top:0;z-index:2;background:var(--acc);color:#fff;padding:calc(10px + env(safe-area-inset-top)) 16px 10px;display:flex;align-items:center;gap:10px}
header h1{font-size:17px;margin:0;font-weight:600;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}header a{color:#fff;text-decoration:none;font-size:14px;opacity:.8}
main{padding:12px 14px;max-width:900px;margin:auto}h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin:18px 2px 8px;font-weight:600}
.card{background:var(--card);border-radius:12px;padding:12px 14px;margin:0 0 10px;box-shadow:0 1px 0 var(--line)}
.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}@media(min-width:700px){.grid{grid-template-columns:repeat(4,1fr)}}
.tile{background:var(--card);border-radius:12px;padding:12px;text-decoration:none;color:var(--ink);display:block;box-shadow:0 1px 0 var(--line)}
.tile b{display:block;font-size:24px;line-height:1.1}.tile span{font-size:13px;color:var(--muted)}.tile.hot b{color:var(--warn)}
.bar{height:10px;background:var(--line);border-radius:5px;overflow:hidden;margin:8px 0 4px}.bar i{display:block;height:100%;background:var(--ok)}
.muted{color:var(--muted);font-size:13px}a{color:var(--blue)}.row{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}
.list a.item{display:block;background:var(--card);border-radius:12px;padding:10px 12px;margin:0 0 8px;color:var(--ink);text-decoration:none;box-shadow:0 1px 0 var(--line)}
.pill{display:inline-block;font-size:12px;padding:2px 8px;border-radius:10px;background:#efece5;white-space:nowrap}.pill.hot{background:#fdebd3;color:var(--warn)}
.tabs{display:flex;gap:6px;overflow-x:auto;padding:2px 0 8px;scrollbar-width:none}.tabs a{flex:none;padding:5px 11px;border-radius:15px;background:#e7e4dc;color:var(--ink);text-decoration:none;font-size:13px}.tabs a.on{background:var(--acc);color:#fff}
input,textarea{font:inherit;padding:9px 10px;border:1px solid #d8d4cb;border-radius:9px;width:100%;background:#fff}
button,.btn{font:inherit;padding:10px 14px;border:0;border-radius:9px;background:var(--acc);color:#fff;text-decoration:none;display:inline-block;cursor:pointer}
button.ghost{background:#efece5;color:var(--ink)}button.red{background:#fbe4e1;color:#b42318}.actions form{display:flex;gap:8px;margin:8px 0}.actions form input{flex:1}
nav{position:fixed;bottom:0;left:0;right:0;background:#fff;border-top:1px solid var(--line);display:flex;padding-bottom:env(safe-area-inset-bottom);z-index:2}
nav a{flex:1;text-align:center;padding:8px 0 6px;font-size:12px;color:var(--muted);text-decoration:none}nav a b{display:block;font-size:20px;line-height:1.2}nav a.on{color:var(--ink);font-weight:600}
.photos img{width:100px;height:100px;object-fit:cover;border-radius:8px;margin:6px 6px 0 0}.err{background:#fbe4e1;color:#b42318;padding:10px 12px;border-radius:9px;margin:0 0 10px}
.tl{border-left:2px solid var(--line);margin:6px 0 0 4px;padding-left:12px}.tl div{margin:0 0 6px}svg text{font-size:10px;fill:var(--muted)}
#install{display:none}`;

function page(title: string, body: string, opts: { tab?: string; back?: string; status?: number; headers?: Record<string, string>; bare?: boolean } = {}) {
  const tab = (key: string, icon: string, name: string, href: string) => `<a href="${href}" class="${opts.tab === key ? 'on' : ''}"><b>${icon}</b>${name}</a>`;
  const nav = opts.bare ? '' : `<nav>${tab('home', '🏠', 'Главная', '/crm')}${tab('orders', '🛍', 'Заказы', '/crm/orders')}${tab('clients', '👥', 'Клиенты', '/crm/clients')}</nav>`;
  return new Response(`<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex">
<meta name="theme-color" content="#1f1f1f"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Aliiabuyer"><meta name="apple-mobile-web-app-status-bar-style" content="black">
<link rel="manifest" href="/crm/manifest.webmanifest"><link rel="apple-touch-icon" href="/crm/icon-180.png"><link rel="icon" href="/crm/icon-192.png">
<title>${esc(title)}</title><style>${CSS}</style></head><body>
<header>${opts.back ? `<a href="${opts.back}">‹ Назад</a>` : ''}<h1>${esc(title)}</h1></header><main>${body}</main>${nav}
<script>if('serviceWorker'in navigator)navigator.serviceWorker.register('/crm/sw.js',{scope:'/crm'}).catch(()=>{});</script>
</body></html>`, { status: opts.status ?? 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...opts.headers } });
}

const MANIFEST = JSON.stringify({
  name: 'Aliiabuyer', short_name: 'Aliiabuyer', lang: 'ru', start_url: '/crm', scope: '/crm', display: 'standalone',
  background_color: '#f6f5f2', theme_color: '#1f1f1f', description: 'Заказы и клиенты Aliia Buyer',
  icons: [{ src: '/crm/icon-192.png', sizes: '192x192' }, { src: '/crm/icon-512.png', sizes: '512x512' },
    { src: '/crm/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }],
});

// Сервис-воркер: страницы всегда свежие из сети, без сети показывает последнюю открытую версию
const SW = `const C='crm-v1';
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(['/crm/icon-192.png'])))});
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET'||!new URL(r.url).pathname.startsWith('/crm'))return;
e.respondWith(fetch(r).then(res=>{if(res.ok&&r.mode==='navigate'){const copy=res.clone();caches.open(C).then(c=>c.put(r,copy))}return res})
.catch(()=>caches.match(r).then(m=>m||new Response('<meta charset=utf-8><body style="font:16px system-ui;padding:40px">Нет интернета. Откройте приложение, когда связь появится.',{headers:{'content-type':'text/html; charset=utf-8'}}))))});`;

const png = (b64: string) => new Response(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' } });

// ---------- Данные ----------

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

/** Доход Алии с заказа в батах: что заплатил клиент (по реальному курсу) минус цена товаров */
export function income(o: Order, d: Pick<CrmDeps, 'pricing' | 'realRate'>): number {
  if (typeof o.incomeThb === 'number') return o.incomeThb;
  if (!o.rub) return 0;
  const p = d.pricing ?? DEFAULT_PRICING, rate = d.realRate ?? 2.7;
  const goods = o.thb ?? o.rub / (p.thbRub * (1 + p.commissionPct / 100));
  return Math.max(0, o.rub / rate - goods);
}

const who = (o: Order) => `${o.check?.length ? '⚠️ ' : ''}${esc(o.name)}${o.username ? ` · @${esc(o.username)}` : ''}${o.source === 'ig' ? ' · Instagram' : ''}`;
const itemsShort = (o: Order) => esc(o.items.map(i => (i.url ? site(i.url) : 'скриншот') + (i.note ? `: ${i.note}` : '')).join('; ').slice(0, 110));

function orderItem(o: Order, now: number) {
  const todo = TODO[o.status];
  const late = todo && now - lastChange(o) > DAY;
  return `<a class="item" href="/crm/o/${o.id}"><div class="row"><b>№${o.id} · ${who(o)}</b><span class="pill${late ? ' hot' : ''}">${STATUS_TITLES[o.status]}</span></div>
<div class="muted">${itemsShort(o)}</div><div class="row muted"><span>${date(o.createdAt)}${late ? ` · <span style="color:var(--warn)">ждёт ${ago(now - lastChange(o))}</span>` : ''}</span><span>${o.rub ? fmtRub(o.rub) : ''}</span></div></a>`;
}

// ---------- Экраны ----------

function homePage(list: Order[], d: CrmDeps) {
  const now = d.now();
  const todo = (s: Status) => list.filter(o => o.status === s);
  const tile = (s: Status, label: string) => {
    const n = todo(s).length, late = todo(s).some(o => now - lastChange(o) > DAY);
    return `<a class="tile${late ? ' hot' : ''}" href="/crm/orders?status=${s}"><b>${n}</b><span>${label}</span></a>`;
  };
  const urgent = list.filter(o => TODO[o.status] && now - lastChange(o) > DAY).sort((a, b) => lastChange(a) - lastChange(b)).slice(0, 5);

  const t = local(now), monthStart = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1) - TZ;
  const month = list.filter(o => EARNED.includes(o.status) && paidAt(o) >= monthStart);
  const inc = month.reduce((s, o) => s + income(o, d), 0);
  const rub = month.reduce((s, o) => s + (o.rub ?? 0), 0);
  const goal = d.goalThb ?? 200_000;
  const dayOfMonth = t.getUTCDate(), daysInMonth = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  const forecast = dayOfMonth >= 3 ? inc / dayOfMonth * daysInMonth : 0;
  const waiting = list.filter(o => o.status === 'priced' || o.status === 'paid_claimed').reduce((s, o) => s + income(o, d), 0);

  // Новые заказы по дням за 30 дней
  const days = Array.from({ length: 30 }, (_, i) => { const start = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - 29 + i) - TZ; return { start, n: 0 }; });
  for (const o of list) { const i = days.findIndex(x => o.createdAt >= x.start && o.createdAt < x.start + DAY); if (i >= 0) days[i].n++; }
  const max = Math.max(1, ...days.map(x => x.n)), W = 330, H = 90, bw = W / 30;
  const bars = days.map((x, i) => `<rect x="${(i * bw + 1).toFixed(1)}" y="${(H - 14 - x.n / max * (H - 28)).toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${(x.n / max * (H - 28)).toFixed(1)}" rx="2" fill="${i === 29 ? '#1a5fb4' : '#c9c4b8'}"><title>${local(x.start + TZ).toISOString().slice(5, 10)}: ${x.n}</title></rect>`).join('');
  const total30 = days.reduce((s, x) => s + x.n, 0);

  const byClient = new Map<number, { name: string; n: number; rub: number }>();
  for (const o of month) { const c = byClient.get(o.userId) ?? { name: o.name, n: 0, rub: 0 }; c.n++; c.rub += o.rub ?? 0; byClient.set(o.userId, c); }
  const top = [...byClient.entries()].sort((a, b) => b[1].rub - a[1].rub).slice(0, 5);

  return page('Aliiabuyer', `
<div class="card" id="install"><b>Установите приложение</b><div class="muted">iPhone: кнопка «Поделиться» → «На экран Домой». Android: меню ⋮ → «Установить приложение».</div></div>
<script>if(!matchMedia('(display-mode: standalone)').matches&&!navigator.standalone)document.getElementById('install').style.display='block'</script>
${list.length ? '' : `<div class="card"><b>Заказов пока нет</b><div class="muted">Новые заказы появятся здесь, когда клиенты оформят их через бота. Старые заказы из переписок Instagram можно перенести файлом.</div><div style="height:8px"></div><a class="btn" href="/crm/import">Перенести заказы из переписок</a></div>`}
<h2>Сделать сейчас</h2><div class="grid">${tile('new', 'указать сумму')}${tile('paid_claimed', 'проверить оплату')}${tile('paid', 'выкупить')}${tile('bought', 'отправить')}</div>
${urgent.length ? `<h2>Ждут больше суток</h2><div class="list">${urgent.map(o => orderItem(o, now)).join('')}</div>` : ''}
<h2>${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}</h2>
<div class="card"><div class="row"><span>Доход ≈ <b style="font-size:22px">${thb(inc)}</b></span><span class="muted">цель ${thb(goal)}</span></div>
<div class="bar"><i style="width:${Math.min(100, inc / goal * 100).toFixed(1)}%"></i></div>
<div class="muted">${Math.round(inc / goal * 100)}% цели${forecast ? ` · прогноз на месяц ≈ ${thb(forecast)}` : ''}${waiting ? ` · ещё ≈ ${thb(waiting)} ждут оплаты` : ''}</div></div>
<div class="grid"><div class="tile"><b>${month.length}</b><span>${plural(month.length, 'оплаченный заказ', 'оплаченных заказа', 'оплаченных заказов')}</span></div>
<div class="tile"><b>${month.length ? thb(inc / month.length) : '—'}</b><span>доход с заказа</span></div>
<div class="tile"><b>${fmtRub(rub)}</b><span>оплатили клиенты</span></div>
<div class="tile"><b>${byClient.size}</b><span>${plural(byClient.size, 'клиент', 'клиента', 'клиентов')}</span></div></div>
<h2>Новые заказы за 30 дней · ${total30}</h2><div class="card"><svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Новые заказы по дням">${bars}
<text x="0" y="${H - 2}">${local(days[0].start + TZ).toISOString().slice(8, 10)}.${local(days[0].start + TZ).toISOString().slice(5, 7)}</text><text x="${W}" y="${H - 2}" text-anchor="end">сегодня</text></svg></div>
${top.length ? `<h2>Лучшие клиенты месяца</h2><div class="card">${top.map(([id, c]) => `<div class="row"><a href="/crm/orders?status=all&client=${id}">${esc(c.name)}</a><span class="muted">${c.n} · ${fmtRub(c.rub)}</span></div>`).join('')}</div>` : ''}
<p class="muted">Доход считается как оплата клиента по реальному курсу ${String(d.realRate ?? 2.7).replace('.', ',')} ₽ минус цена товаров по сайту. Учтены заказы из бота и перенесённые из переписок. <a href="/crm/import">Перенести заказы</a></p>`, { tab: 'home' });
}

function ordersPage(list: Order[], status: string, q: string, client: string, now: number) {
  const counts = new Map<string, number>();
  for (const o of list) counts.set(o.status, (counts.get(o.status) ?? 0) + 1);
  const qs = (s: string) => `/crm/orders?status=${s}${q ? `&q=${encodeURIComponent(q)}` : ''}${client ? `&client=${client}` : ''}`;
  const tab = (key: string, title: string, n: number) => `<a href="${qs(key)}" class="${status === key ? 'on' : ''}">${title} ${n}</a>`;
  const toCheck = list.filter(o => o.check?.length).length;
  const tabs = [tab('open', 'В работе', list.filter(o => OPEN.includes(o.status)).length), ...(toCheck ? [tab('check', '⚠️ Проверить', toCheck)] : []), tab('all', 'Все', list.length),
    ...(Object.keys(STATUS_TITLES) as Status[]).filter(s => counts.get(s)).map(s => tab(s, STATUS_TITLES[s], counts.get(s)!))].join('');
  const needle = q.toLowerCase();
  const shown = list.filter(o => (status === 'all' || (status === 'check' ? !!o.check?.length : status === 'open' ? OPEN.includes(o.status) : o.status === status))
    && (!client || String(o.userId) === client)
    && (!needle || JSON.stringify([o.id, o.name, o.username, o.items, o.track, o.note]).toLowerCase().includes(needle)));
  const sum = shown.reduce((s, o) => s + (o.rub ?? 0), 0);
  return page('Заказы', `<form method="get"><input type="hidden" name="status" value="${esc(status)}">${client ? `<input type="hidden" name="client" value="${esc(client)}">` : ''}
<input type="search" name="q" value="${esc(q)}" placeholder="🔍 Имя, ник, товар, трек"></form><div style="height:8px"></div>
<div class="tabs">${tabs}</div>${client ? `<p class="muted">Заказы одного клиента · <a href="${`/crm/orders?status=${status}`}">показать всех</a></p>` : ''}
${shown.length ? `<div class="list">${shown.map(o => orderItem(o, now)).join('')}</div><p class="muted">${shown.length} ${plural(shown.length, 'заказ', 'заказа', 'заказов')} на ${fmtRub(sum)}</p>`
    : '<p class="muted">Заказов нет.</p>'}`, { tab: 'orders' });
}

function orderPage(o: Order, d: CrmDeps, err?: string) {
  const now = d.now();
  const items = o.items.map((it, i) => `<div style="margin:0 0 10px"><b>${i + 1}.</b> ${it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener">${esc(site(it.url))} ↗</a>` : 'Товар со скриншота'}
${it.note ? `<div>${esc(it.note)}</div>` : ''}${it.thb ? `<div class="muted">${fmtThb(it.thb)}</div>` : ''}${it.photo ? `<div class="photos"><a href="/crm/photo?f=${encodeURIComponent(it.photo)}" target="_blank"><img src="/crm/photo?f=${encodeURIComponent(it.photo)}" alt="товар ${i + 1}" loading="lazy"></a></div>` : ''}</div>`).join('');
  const act = (action: string, label: string, cls = '') => `<form method="post"><input type="hidden" name="action" value="${action}"><button class="${cls}">${label}</button></form>`;
  const input = (action: string, label: string, ph: string) => `<form method="post"><input type="hidden" name="action" value="${action}"><input name="value" placeholder="${ph}" required inputmode="${action === 'price' ? 'decimal' : 'text'}"><button>${label}</button></form>`;
  let actions = '';
  if (o.status === 'new') actions = input('price', 'Отправить', 'Сумма по сайту, бат (или «5800 ₽»)') + act('na', 'Нет в наличии', 'red');
  if (o.status === 'priced' || o.status === 'paid_claimed') actions = act('paid', '✅ Оплата получена') + input('price', 'Изменить', 'Другая сумма, бат') + act('cancel', 'Отменить заказ', 'red');
  if (o.status === 'paid') actions = act('bought', '🛍 Выкуплено') + act('cancel', 'Отменить заказ', 'red');
  if (o.status === 'bought') actions = input('ship', 'Отправлено', 'Трек-номер');
  const inc = income(o, d);
  const history = (o.history ?? [{ at: o.createdAt, status: 'new' as Status }]).map(h => `<div>${STATUS_TITLES[h.status]} <span class="muted">${date(h.at)}</span></div>`).join('');
  const check = o.check?.length ? `<div class="card" style="background:#fff7e6"><b>⚠️ Перенесено из переписки в Instagram, нужна проверка</b>
<ul style="margin:6px 0 4px;padding-left:18px">${o.check.map(c => `<li>${esc(c)}</li>`).join('')}</ul>
<p class="muted" style="margin:0 0 6px">Сумма, статус и товары найдены автоматически. Поправьте, что не так (сумму — в заметке), и отметьте проверенным.</p>
<div class="actions">${act('verify', '✅ Всё верно')}${act('notorder', '🗑 Это не заказ', 'red')}</div></div>` : '';
  return page(`Заказ №${o.id}`, `${err ? `<div class="err">${esc(err)}</div>` : ''}${check}
<div class="card"><div class="row"><b>${STATUS_TITLES[o.status]}</b><span class="muted">${ago(now - lastChange(o))} назад</span></div>
${TODO[o.status] ? `<div style="margin-top:4px">Дальше: <b>${TODO[o.status]}</b></div>` : ''}${actions ? `<div class="actions">${actions}</div>` : ''}</div>
<div class="card"><b>${esc(o.name)}</b>${o.source === 'ig' ? ' · <a href="https://www.instagram.com/direct/inbox/">из директа Instagram</a>' : o.username ? ` · <a href="https://t.me/${esc(o.username)}">@${esc(o.username)} в Telegram</a>` : ` · <a href="tg://user?id=${o.userId}">написать в Telegram</a>`}<br>
<a href="/crm/orders?status=all&client=${o.userId}">все заказы клиента</a></div>
<div class="card"><div class="row"><span>Сумма клиенту</span><b>${o.rub ? fmtRub(o.rub) : 'не указана'}</b></div>
${o.thb ? `<div class="row muted"><span>Цена на сайте</span><span>${fmtThb(o.thb)}</span></div>` : ''}${inc ? `<div class="row muted"><span>Доход ≈</span><span>${thb(inc)}</span></div>` : ''}
${o.track ? `<div class="row"><span>Трек</span><b>${esc(o.track)}</b></div>` : ''}</div>
<h2>Товары · ${o.items.length}</h2><div class="card">${items}</div>
<h2>Заметка</h2><form class="card" method="post"><input type="hidden" name="action" value="note"><textarea name="value" rows="3" placeholder="Видите только вы: размеры, договорённости, замены">${esc(o.note ?? '')}</textarea><div style="height:8px"></div><button class="ghost">Сохранить заметку</button></form>
<h2>История</h2><div class="card"><div class="tl">${history}</div></div>`, { tab: 'orders', back: '/crm/orders' });
}

function clientsPage(list: Order[], d: CrmDeps) {
  const by = new Map<number, { name: string; username?: string; n: number; rub: number; inc: number; last: number; open: number }>();
  for (const o of list) {
    const c = by.get(o.userId) ?? { name: o.name, username: o.username, n: 0, rub: 0, inc: 0, last: 0, open: 0 };
    if (o.status !== 'cancelled') c.n++;
    if (EARNED.includes(o.status)) { c.rub += o.rub ?? 0; c.inc += income(o, d); }
    if (OPEN.includes(o.status)) c.open++;
    c.last = Math.max(c.last, o.createdAt);
    by.set(o.userId, c);
  }
  const repeat = [...by.values()].filter(c => c.n > 1).length;
  const rows = [...by.entries()].sort((a, b) => b[1].last - a[1].last).map(([id, c]) => `<a class="item" href="/crm/orders?status=all&client=${id}">
<div class="row"><b>${esc(c.name)}${c.username ? ` · @${esc(c.username)}` : ''}</b>${c.open ? `<span class="pill">${c.open} в работе</span>` : ''}</div>
<div class="row muted"><span>${c.n} ${plural(c.n, 'заказ', 'заказа', 'заказов')} · последний ${date(c.last).slice(0, 5)}</span><span>${fmtRub(c.rub)}${c.inc ? ` · ≈ ${thb(c.inc)}` : ''}</span></div></a>`).join('');
  return page('Клиенты', `<div class="grid"><div class="tile"><b>${by.size}</b><span>${plural(by.size, 'клиент', 'клиента', 'клиентов')}</span></div>
<div class="tile"><b>${repeat}</b><span>заказали повторно</span></div></div><div style="height:10px"></div>
${by.size ? `<div class="list">${rows}</div>` : '<p class="muted">Пока нет клиентов.</p>'}`, { tab: 'clients' });
}

function loginPage(msg = '', sent = false) {
  return page('Aliiabuyer', `${msg ? `<div class="err">${esc(msg)}</div>` : ''}
<div class="card"><b>Вход</b><p class="muted">Бот пришлёт код в Telegram Алие (и тем, кому разрешён доступ).</p>
<form method="post" action="/crm/code"><button class="${sent ? 'ghost' : ''}">${sent ? 'Прислать код ещё раз' : 'Прислать код в Telegram'}</button></form></div>
${sent ? `<div class="card"><form method="post" action="/crm/login"><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="Код из 6 цифр" required autofocus><div style="height:8px"></div><button>Войти</button></form></div>` : ''}
<p class="muted">Можно и так: написать боту /crm и открыть ссылку.</p>`, { bare: true, status: msg ? 401 : 200 });
}

const TG_PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CRM</title><script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>body{font:16px -apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:90vh;color:#76736b;margin:0}</style></head>
<body><p id="m">Открываю CRM…</p><script>
const tg=window.Telegram&&Telegram.WebApp;if(tg){tg.ready();tg.expand();}
const m=document.getElementById('m');
if(!tg||!tg.initData){m.textContent='Откройте CRM кнопкой в чате с ботом.';}
else fetch('/crm/tg',{method:'POST',body:tg.initData,credentials:'same-origin'}).then(r=>{if(r.ok)location.replace('/crm');else m.textContent=r.status===403?'Эта кнопка только для Алии.':'Не получилось войти, попробуйте ещё раз.';}).catch(()=>{m.textContent='Нет связи, попробуйте ещё раз.';});
</script></body></html>`;

const hmac = async (key: Uint8Array<ArrayBuffer>, data: string) => {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(data)));
};

/** Проверка подписи Telegram Mini App (initData). Возвращает пользователя, если подпись верна и данные свежие (сутки) */
export async function verifyInitData(initData: string, botToken: string, now: number): Promise<{ id: number } | null> {
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const check = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = await hmac(new TextEncoder().encode('WebAppData'), botToken);
  const got = [...await hmac(secret, check)].map(b => b.toString(16).padStart(2, '0')).join('');
  if (got.length !== hash.length) return null;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ hash.charCodeAt(i);
  if (diff) return null;
  const authDate = Number(p.get('auth_date')) * 1000;
  if (!authDate || now - authDate > DAY) return null;
  try {
    const user = JSON.parse(p.get('user') ?? '') as { id?: number };
    return typeof user.id === 'number' ? { id: user.id } : null;
  } catch { return null; }
}

async function startSession(d: CrmDeps, value: unknown) {
  const sid = randomId();
  await d.store.set(`crm:s:${sid}`, value, d.now() + SESSION_TTL);
  return new Response(null, { status: 303, headers: { location: '/crm', 'set-cookie': `crm=${sid}; Path=/crm; Max-Age=${SESSION_TTL / 1000}; HttpOnly; Secure; SameSite=Lax` } });
}

interface Avatar { b64: string; type: string }
const AVATAR_KEY = 'crm:avatar';
/**
 * Аватарка Алии из Instagram для иконки. Ссылки на картинки Instagram временные,
 * поэтому сами байты храним неделю; если Instagram недоступен, остаётся сумка с буквой A.
 */
export async function avatar(d: CrmDeps): Promise<Avatar | null> {
  if (!d.avatarUrl) return null;
  const now = d.now();
  const cached = await d.store.get<Avatar | { none: true }>(AVATAR_KEY, now);
  if (cached) return 'b64' in cached ? cached : null;
  let got: Avatar | null = null;
  try {
    const src = await d.avatarUrl();
    if (src) {
      const res = await (d.fetch ?? fetch)(src);
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
      const buf = new Uint8Array(await res.arrayBuffer());
      if (res.ok && type.startsWith('image/') && buf.length > 100 && buf.length < 1_000_000) {
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        got = { b64: btoa(bin), type };
      }
    }
  } catch (err) {
    console.log('CRM: аватарка не получена', (err as Error).message);
  }
  // Неудачу запоминаем на час, чтобы не дёргать Instagram на каждый запрос иконки
  await d.store.set(AVATAR_KEY, got ?? { none: true }, now + (got ? 7 * DAY : 3600_000));
  return got;
}

export interface ImportOrder extends Omit<Order, 'id' | 'rub' | 'track'> {
  igChat?: string; rub?: number | null; track?: string | null;
  /** Откуда заказ, если не из директа Instagram: 'tg', 'whatsapp', 'vk'… (из таблицы Алии) */
  channel?: string;
}

/**
 * Перенос заказов (из переписок или таблицы Алии): каждый получает свой номер, повторный перенос того же заказа пропускается.
 * Всё читается и пишется пакетами: на бесплатном тарифе D1 даёт воркеру не больше 50 запросов за вызов.
 */
export async function importOrders(d: CrmDeps, list: ImportOrder[]) {
  const now = d.now();
  const STATUSES = Object.keys(STATUS_TITLES);
  const valid = list.slice(0, 2000).filter(x => x && typeof x.createdAt === 'number' && STATUSES.includes(x.status));
  let skipped = list.length - valid.length, added = 0, check = 0;
  const keyOf = (x: ImportOrder) => `ord:imp:${String(x.igChat ?? x.userId).slice(0, 120)}:${x.createdAt}`;
  let seq = (await d.store.get<number>('ord:seq', now)) ?? 0;
  const known = await d.store.getMany<number>(valid.map(keyOf), now);
  // Заказ уже перенесён, только если его номер входит в счётчик и под ним тот же заказ (после прерванного переноса это не так)
  const ids = [...new Set([...known.values()].filter(id => typeof id === 'number' && id <= seq))];
  const existing = await d.store.getMany<Order>(ids.map(id => `ord:${id}`), now);
  const writes: [string, unknown][] = [];
  const seen = new Set<string>();
  for (const x of valid) {
    const key = keyOf(x);
    const id = known.get(key);
    const old = id !== undefined ? existing.get(`ord:${id}`) : undefined;
    if (seen.has(key) || (old && old.createdAt === x.createdAt)) { skipped++; continue; }
    seen.add(key);
    const o: Order = {
      id: ++seq, userId: Number(x.userId) || -1, name: String(x.name ?? 'Клиент из Instagram').slice(0, 80), status: x.status,
      items: (Array.isArray(x.items) ? x.items : []).slice(0, 10).map(i => ({ url: typeof i.url === 'string' && /^https?:\/\//.test(i.url) ? i.url.slice(0, 500) : undefined, note: typeof i.note === 'string' ? i.note.slice(0, 300) : undefined })),
      rub: typeof x.rub === 'number' && x.rub > 0 ? x.rub : undefined, track: typeof x.track === 'string' ? x.track.slice(0, 40) : undefined,
      createdAt: x.createdAt, source: !x.channel || x.channel === 'ig' ? 'ig' : undefined,
      check: Array.isArray(x.check) ? x.check.map(String).slice(0, 6) : ['перенесено из переписки'],
      ...(typeof x.incomeThb === 'number' && x.incomeThb >= 0 ? { incomeThb: x.incomeThb } : {}),
      ...(typeof x.note === 'string' && x.note ? { note: x.note.slice(0, 500) } : {}),
      history: [{ at: x.createdAt, status: x.status }],
    };
    if (!o.items.length) o.items = [{ note: 'товар из переписки' }];
    writes.push([`ord:${o.id}`, o], [key, o.id]);
    added++; if (o.check?.length) check++;
  }
  if (writes.length) {
    await d.store.setMany(writes, now + 400 * DAY);
    await d.store.set('ord:seq', seq, now + 3650 * DAY);
  }
  return { added, skipped, check };
}

/** Обрабатывает /crm…; для остальных адресов возвращает null */
export async function handleCrm(req: Request, url: URL, d: CrmDeps): Promise<Response | null> {
  const path = url.pathname.replace(/\/$/, '') || '/';
  if (path !== '/crm' && !path.startsWith('/crm/')) return null;
  const now = d.now();

  // Файлы приложения доступны без входа: без них телефон не предложит установку
  // Открытый ключ для зашифрованного переноса заказов (закрытый остаётся в базе воркера)
  if (path === '/crm/sealkey') return new Response(JSON.stringify(await sealKey(d.store, now)), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  if (path === '/crm/manifest.webmanifest') return new Response(MANIFEST, { headers: { 'content-type': 'application/manifest+json' } });
  if (path === '/crm/sw.js') return new Response(SW, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' } });
  if (path === '/crm/icon-180.png' || path === '/crm/icon-192.png' || path === '/crm/icon-512.png') {
    const av = await avatar(d);
    if (av) return new Response(Uint8Array.from(atob(av.b64), c => c.charCodeAt(0)), { headers: { 'content-type': av.type, 'cache-control': 'public, max-age=86400' } });
    return png(path === '/crm/icon-180.png' ? ICON_180 : path === '/crm/icon-192.png' ? ICON_192 : ICON_512);
  }

  if (path === '/crm/code' && req.method === 'POST') {
    if (!d.actions) return loginPage('Бот не подключён');
    if (await d.store.hit('crm:codes', now, 10 * 60_000) > 5) return loginPage('Слишком часто. Подождите 10 минут.');
    const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    await d.store.set(`crm:code:${code}`, { via: 'code' }, now + CODE_TTL);
    const n = await d.actions.notifyAdmins(`Код для входа в CRM: ${code}\nДействует 10 минут. Если вы не входили в CRM, просто не обращайте внимания.`);
    return n ? loginPage('', true) : loginPage('Некому отправить код: Алия ещё не подключила бота.');
  }
  if (path === '/crm/login' && req.method === 'POST') {
    if (await d.store.hit('crm:tries', now, 10 * 60_000) > 10) return loginPage('Слишком много попыток. Подождите 10 минут.');
    const code = (new URLSearchParams(await req.text()).get('code') ?? '').replace(/\D/g, '');
    const ok = code.length === 6 && await d.store.get(`crm:code:${code}`, now);
    if (!ok) return loginPage('Неверный или устаревший код. Запросите новый.', true);
    await d.store.del(`crm:code:${code}`);
    return startSession(d, ok);
  }
  // Вход одной кнопкой из Telegram (кнопка «CRM» в чате с ботом): Telegram подписывает данные пользователя токеном бота
  if (path === '/crm/tg' && req.method === 'GET') return new Response(TG_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  if (path === '/crm/tg' && req.method === 'POST') {
    if (await d.store.hit('crm:tries', now, 10 * 60_000) > 10) return new Response('Слишком много попыток', { status: 429 });
    const user = await verifyInitData(await req.text(), d.botToken, now);
    if (!user || !d.actions?.canEnter || !await d.actions.canEnter(user.id)) return new Response('Нет доступа', { status: 403 });
    const sid = randomId();
    await d.store.set(`crm:s:${sid}`, { via: 'tg', userId: user.id }, now + SESSION_TTL);
    return new Response('ok', { headers: { 'set-cookie': `crm=${sid}; Path=/crm; Max-Age=${SESSION_TTL / 1000}; HttpOnly; Secure; SameSite=None` } });
  }
  if (path === '/crm/login') {
    const t = url.searchParams.get('t') ?? '';
    const ok = /^[0-9a-f]{36}$/.test(t) && await d.store.get(`crm:t:${t}`, now);
    if (!ok) return loginPage('Ссылка устарела. Запросите код или напишите боту /crm.');
    await d.store.del(`crm:t:${t}`);
    return startSession(d, ok);
  }
  const sid = cookie(req, 'crm');
  const session = sid && /^[0-9a-f]{36}$/.test(sid) ? await d.store.get(`crm:s:${sid}`, now) : null;
  if (path === '/crm/logout') {
    if (sid) await d.store.del(`crm:s:${sid}`);
    return new Response(null, { status: 303, headers: { location: '/crm', 'set-cookie': 'crm=; Path=/crm; Max-Age=0' } });
  }
  if (!session) return loginPage();

  if (path === '/crm/photo') {
    // Фото товаров хранятся в Telegram: берём файл через Bot API, токен наружу не уходит
    const f = url.searchParams.get('f') ?? '';
    const doFetch = d.fetch ?? fetch;
    const info = await doFetch(`https://api.telegram.org/bot${d.botToken}/getFile?file_id=${encodeURIComponent(f)}`).then(r => r.json() as Promise<{ ok: boolean; result?: { file_path?: string } }>).catch(() => null);
    if (!info?.ok || !info.result?.file_path) return new Response('not found', { status: 404 });
    const file = await doFetch(`https://api.telegram.org/file/bot${d.botToken}/${info.result.file_path}`);
    return new Response(file.body, { headers: { 'content-type': file.headers.get('content-type') ?? 'image/jpeg', 'cache-control': 'private, max-age=86400' } });
  }
  if (path === '/crm') return homePage(await allOrders(d), d);
  if (path === '/crm/orders') {
    return ordersPage(await allOrders(d), url.searchParams.get('status') || 'open', (url.searchParams.get('q') ?? '').trim(), (url.searchParams.get('client') ?? '').replace(/[^\d-]/g, ''), now);
  }
  if (path === '/crm/clients') return clientsPage(await allOrders(d), d);
  if (path === '/crm/import') {
    if (req.method !== 'POST') return page('Перенос заказов', `<div class="card"><p>Файл с заказами из переписок Instagram (orders.json). Повторная загрузка того же файла заказы не задвоит.</p>
<form method="post" enctype="multipart/form-data"><input type="file" name="file" accept=".json,application/json" required><div style="height:8px"></div><button>Перенести</button></form></div>`, { tab: 'orders', back: '/crm' });
    const form = await req.formData().catch(() => null);
    const file = form?.get('file');
    let data: { orders?: ImportOrder[] } | null = null;
    try { data = JSON.parse(typeof file === 'string' ? file : await (file as Blob).text()); } catch { /* ниже */ }
    if (!data?.orders?.length) return page('Перенос заказов', '<div class="err">Не похоже на файл заказов.</div>', { status: 400, back: '/crm/import' });
    const r = await importOrders(d, data.orders);
    if (r.added && d.actions) await d.actions.notifyAdmins(`📥 В CRM перенесено ${r.added} заказов из ваших переписок в Instagram. ${r.check} из них с пометкой ⚠️: сумма, статус или товары найдены автоматически и требуют проверки. Откройте CRM → Заказы → «⚠️ Проверить».`).catch(() => 0);
    return page('Перенос заказов', `<div class="card">Перенесено: <b>${r.added}</b>, уже были: ${r.skipped}. Требуют проверки: ${r.check}.</div><a class="btn" href="/crm/orders?status=check">Открыть «Проверить»</a>`, { tab: 'orders', back: '/crm' });
  }
  const m = path.match(/^\/crm\/o\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    const o = await d.store.get<Order>(`ord:${id}`, now);
    if (!o) return page('Нет заказа', '<p>Заказ не найден.</p>', { status: 404, back: '/crm/orders' });
    if (req.method === 'POST') {
      const form = new URLSearchParams(await req.text());
      const action = form.get('action') ?? '', value = (form.get('value') ?? '').trim();
      let err: string | null = null;
      if (action === 'note') {
        o.note = value.slice(0, 2000) || undefined;
        await d.store.set(`ord:${o.id}`, o, now + 400 * DAY);
      } else if (action === 'verify' || action === 'notorder') {
        // Проверка перенесённого заказа: «всё верно» снимает пометку, «не заказ» отменяет без сообщений клиенту
        delete o.check;
        if (action === 'notorder') { o.status = 'cancelled'; (o.history ??= []).push({ at: now, status: 'cancelled' }); o.note = [o.note, 'Не заказ (перенесено из переписки)'].filter(Boolean).join('\n'); }
        await d.store.set(`ord:${o.id}`, o, now + 400 * DAY);
      } else {
        err = d.actions ? await d.actions.run(id, action, value) : 'Бот не подключён';
      }
      return new Response(null, { status: 303, headers: { location: `/crm/o/${id}${err ? `?err=${encodeURIComponent(err)}` : ''}` } });
    }
    return orderPage(o, d, url.searchParams.get('err') ?? undefined);
  }
  return page('Нет страницы', '<p>Такой страницы нет.</p>', { status: 404, back: '/crm' });
}
