// Чистые проверки текста: ссылки, упоминания, номера телефонов. Без Телеграма, легко тестировать.

export interface Entity { type: string; offset: number; length: number; url?: string }

/** Запись белого списка: «домен» или «домен/путь», например uniqlo.com или t.me/fromthailand_rus */
export function isAllowedUrl(raw: string, allowed: string[]): boolean {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return false;
  }
  if (url.protocol === 'tg:') return false; // tg://resolve?domain=... — обход фильтра
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const path = url.pathname.toLowerCase().replace(/\/+$/, '');
  return allowed.some(entry => {
    const [h, ...rest] = entry.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/');
    const p = rest.length ? '/' + rest.join('/').replace(/\/+$/, '') : '';
    const hostOk = host === h || host.endsWith('.' + h);
    const pathOk = !p || path === p || path.startsWith(p + '/');
    return hostOk && pathOk;
  });
}

const SLICE = (text: string, e: Entity) => text.slice(e.offset, e.offset + e.length);

// Ссылки, которые Телеграм иногда не подсвечивает: «t.me/xxx», «telegram.me/xxx», «wa.me/...»
const BARE_LINK = /\b(?:t|telegram|wa)\s*\.\s*me\s*\/\s*[\w+/-]+/gi;

/** Все ссылки сообщения: из разметки Телеграма и «голые» t.me/wa.me в тексте */
export function extractUrls(text: string, entities: Entity[] = []): string[] {
  const urls: string[] = [];
  for (const e of entities) {
    if (e.type === 'url') urls.push(SLICE(text, e));
    else if (e.type === 'text_link' && e.url) urls.push(e.url);
  }
  for (const m of text.matchAll(BARE_LINK)) urls.push(m[0].replace(/\s+/g, ''));
  return urls;
}

/** @упоминания (без @), в нижнем регистре */
export function extractMentions(text: string, entities: Entity[] = []): string[] {
  return entities.filter(e => e.type === 'mention').map(e => SLICE(text, e).replace(/^@/, '').toLowerCase());
}

/**
 * Похоже ли на номер телефона. Ловим российские (+7/8 и 10 цифр с 9) и тайские (+66, 06/08/09)
 * номера с любыми пробелами, дефисами и скобками. Цены («1 290 бат») и короткие числа не трогаем.
 */
export function findPhone(text: string, entities: Entity[] = []): string | null {
  const ent = entities.find(e => e.type === 'phone_number');
  if (ent) return SLICE(text, ent);
  // Цифры, между которыми не больше двух разделителей подряд; «+» только в начале
  const candidates = text.matchAll(/(?<![\d+])\+?\(?\d(?:[\s\-.()]{0,2}\d){8,14}(?!\d)/g);
  for (const m of candidates) {
    const digits = m[0].replace(/\D/g, '');
    if (m[0].startsWith('+') && digits.length >= 10 && digits.length <= 15) return m[0];
    if (digits.length === 11 && /^[78]/.test(digits)) return m[0];
    if (digits.length === 10 && /^(9|0[689])/.test(digits)) return m[0];
  }
  return null;
}

/** Нормализованный текст для поиска повторов */
export function fingerprint(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

// ---------- Личка Алии (Telegram Business) ----------

const SHORTENERS = ['bit.ly', 'tinyurl.com', 'cutt.ly', 'clck.ru', 'goo.su', 't.ly', 'is.gd', 'shorturl.at', 'rb.gy', 'vk.cc', 'tiny.cc', 'ow.ly'];
const SPAM_WORDS = /(usdt|крипт[оа]\w*|криптовалют\w*|казино|ставк\w* на спорт|пассивн\w* доход|заработ\w* от \d|доход от \d|инвестиц\w*|арбитраж\w*|трейдинг\w*|интим\w*|эскорт\w*)/i;

/**
 * Явный спам во входящих в личку. Намеренно мягче, чем в группе: клиенты присылают Алие
 * ссылки на товары, фото и свои телефоны, всё это остаётся. Возвращает причину или null.
 */
export function dmSpamReason(text: string, entities: Entity[], allowedLinks: string[]): string | null {
  for (const raw of extractUrls(text, entities)) {
    let host = '';
    try { host = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, ''); } catch { /* ignore */ }
    if (raw.toLowerCase().startsWith('tg:')) return 'ссылка tg://';
    if (/^(t|telegram)\.me$/.test(host) && !isAllowedUrl(raw, allowedLinks)) return 'ссылка на чужую группу, канал или бота';
    if (host === 'wa.me' || host.endsWith('whatsapp.com')) return 'ссылка на WhatsApp';
    if (SHORTENERS.some(s => host === s || host.endsWith('.' + s))) return 'сокращённая ссылка';
  }
  const m = text.match(SPAM_WORDS);
  if (m) return `спам-слова («${m[0]}»)`;
  return null;
}
