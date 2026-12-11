// Директ Instagram через Meta Graph API (Instagram API с единым входом, бизнес-портфолио Aliia Buyer).
// Meta присылает сообщения вебхуком на /ig, ответы уходят запросом POST /{ig-id}/messages.

export interface InstagramConfig {
  /** ID профессионального аккаунта @aliia.buyer */
  accountId: string;
  /** Токен системного пользователя (бессрочный), секрет INSTAGRAM_TOKEN */
  token: string;
  /** Секрет приложения Meta: им подписаны вебхуки */
  appSecret: string;
  /** Любая строка, её же вписать в панели Meta при настройке вебхука */
  verifyToken: string;
  apiBase: string;
}

export interface IgMessage {
  /** Кто написал (IGSID клиента или сам аккаунт, если это эхо) */
  senderId: string;
  recipientId: string;
  mid: string;
  text: string;
  /** Сообщение отправлено со стороны аккаунта Алии (ею самой или через API) */
  isEcho: boolean;
  /** Сообщение с вложением/историей без текста */
  hasAttachment: boolean;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');

/** Проверка подписи X-Hub-Signature-256: чужие запросы на /ig отбрасываются */
export async function verifySignature(body: string, header: string | null, appSecret: string): Promise<boolean> {
  if (!header?.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  const got = header.slice(7).toLowerCase();
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** GET-запрос Meta при подключении вебхука: вернуть hub.challenge, если токен совпал */
export function verifyChallenge(url: URL, verifyToken: string): string | null {
  if (url.searchParams.get('hub.mode') !== 'subscribe') return null;
  if (!verifyToken || url.searchParams.get('hub.verify_token') !== verifyToken) return null;
  return url.searchParams.get('hub.challenge');
}

interface RawWebhook {
  object?: string;
  entry?: { id?: string; messaging?: {
    sender?: { id?: string }; recipient?: { id?: string };
    message?: { mid?: string; text?: string; is_echo?: boolean; is_deleted?: boolean; attachments?: unknown[] };
  }[] }[];
}

export function parseWebhook(json: unknown): IgMessage[] {
  const w = json as RawWebhook;
  if (w?.object !== 'instagram') return [];
  const out: IgMessage[] = [];
  for (const e of w.entry ?? []) {
    for (const m of e.messaging ?? []) {
      const msg = m.message;
      if (!msg?.mid || msg.is_deleted || !m.sender?.id || !m.recipient?.id) continue;
      out.push({
        senderId: m.sender.id, recipientId: m.recipient.id, mid: msg.mid,
        text: msg.text ?? '', isEcho: !!msg.is_echo, hasAttachment: !!msg.attachments?.length,
      });
    }
  }
  return out;
}

type Fetch = typeof fetch;

/** Отправить текст клиенту. Instagram принимает до 1000 байт и только в течение 24 ч после его сообщения */
export async function sendText(cfg: InstagramConfig, recipientId: string, text: string, f: Fetch = fetch): Promise<string | undefined> {
  const res = await f(`${cfg.apiBase}/${cfg.accountId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
    body: JSON.stringify({ recipient: { id: recipientId }, message: { text: clip(text, 1000) } }),
  });
  const data = await res.json().catch(() => ({})) as { message_id?: string; error?: { message?: string } };
  if (!res.ok) throw new Error(`Instagram: ${data.error?.message ?? res.status}`);
  return data.message_id;
}

export interface IgTurn { fromAliia: boolean; text: string; time: string }

/**
 * Последние сообщения переписки с клиентом (старые первыми), включая сообщения самой Алии,
 * чтобы помощник видел контекст, даже если разговор начался до его включения.
 */
export async function fetchHistory(cfg: InstagramConfig, userId: string, limit = 12, f: Fetch = fetch): Promise<IgTurn[]> {
  const url = `${cfg.apiBase}/${cfg.accountId}/conversations?platform=instagram&user_id=${encodeURIComponent(userId)}`
    + `&fields=${encodeURIComponent(`messages.limit(${limit}){message,from,created_time}`)}`;
  const res = await f(url, { headers: { authorization: `Bearer ${cfg.token}` } });
  const data = await res.json().catch(() => ({})) as {
    data?: { messages?: { data?: { message?: string; from?: { id?: string }; created_time?: string }[] } }[];
    error?: { message?: string };
  };
  if (!res.ok) throw new Error(`Instagram история: ${data.error?.message ?? res.status}`);
  const msgs = data.data?.[0]?.messages?.data ?? [];
  return msgs
    .map(m => ({ fromAliia: m.from?.id === cfg.accountId, text: (m.message ?? '').trim(), time: m.created_time ?? '' }))
    .filter(m => m.text)
    .reverse();
}

/** Имя и @username клиента для карточки черновика */
export async function fetchProfile(cfg: InstagramConfig, userId: string, f: Fetch = fetch): Promise<{ name?: string; username?: string }> {
  const res = await f(`${cfg.apiBase}/${encodeURIComponent(userId)}?fields=name,username`, { headers: { authorization: `Bearer ${cfg.token}` } });
  if (!res.ok) return {};
  return await res.json().catch(() => ({})) as { name?: string; username?: string };
}

/** Адрес аватарки самого аккаунта (@aliia.buyer); только чтение профиля */
export async function fetchOwnAvatar(cfg: InstagramConfig, f: Fetch = fetch): Promise<string | undefined> {
  const res = await f(`${cfg.apiBase}/${cfg.accountId}?fields=profile_picture_url`, { headers: { authorization: `Bearer ${cfg.token}` } });
  if (!res.ok) return undefined;
  const data = await res.json().catch(() => ({})) as { profile_picture_url?: string };
  return data.profile_picture_url;
}

/** Подписать аккаунт на вебхуки сообщений (один раз после получения токена) */
export async function subscribe(cfg: InstagramConfig, f: Fetch = fetch): Promise<string> {
  const res = await f(`${cfg.apiBase}/${cfg.accountId}/subscribed_apps?subscribed_fields=messages`, {
    method: 'POST', headers: { authorization: `Bearer ${cfg.token}` },
  });
  return `${res.status} ${await res.text()}`;
}

/** Обрезать по байтам UTF-8, не ломая символы */
export function clip(text: string, maxBytes: number): string {
  const enc = new TextEncoder();
  if (enc.encode(text).length <= maxBytes) return text;
  let out = '';
  for (const ch of text) {
    if (enc.encode(out + ch + '…').length > maxBytes) break;
    out += ch;
  }
  return out + '…';
}
