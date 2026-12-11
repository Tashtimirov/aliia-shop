// Цена для клиента в рублях: баты × курс + комиссия (процент, но не меньше минимума).
// По умолчанию как считает Алия с осени 2026: курс 3,0 + 30 % = «курс с комиссией 3,9».
export interface Pricing { thbRub: number; commissionPct: number; commissionMinRub: number }

export const DEFAULT_PRICING: Pricing = { thbRub: 3.0, commissionPct: 30, commissionMinRub: 1300 };

/** Сумма заказа в рублях без доставки, округлённая вверх до 10 ₽ */
export function priceRub(thb: number, p: Pricing = DEFAULT_PRICING): number {
  const base = thb * p.thbRub;
  const commission = Math.max(base * p.commissionPct / 100, p.commissionMinRub);
  return Math.ceil((base + commission) / 10) * 10;
}

export const fmtRub = (n: number) => `${n.toLocaleString('ru-RU')} ₽`;
export const fmtThb = (n: number) => `${n.toLocaleString('ru-RU')} бат`;

const num = (s: string) => {
  const clean = s.replace(/\s/g, '').replace(/,(?=\d{3}(\D|$))/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.');
  const n = Number(clean);
  return Number.isFinite(n) && n > 0 && n < 10_000_000 ? n : null;
};

/** «1 290 бат», «฿1,290», «990 thb» → 1290. Число без валюты не считается ценой (это может быть размер). */
export function findThb(text: string): number | null {
  const m = text.match(/(?:฿\s*(\d[\d\s.,]*\d|\d))|(\d[\d\s.,]*\d|\d)\s*(?:бат\w*|฿|thb\b)/i);
  return m ? num(m[1] ?? m[2]) : null;
}

/** Ответ Алии на «укажите сумму»: «1490» или «1 490 бат» → баты, «5800 ₽» / «5800р» → рубли */
export function parseAmount(text: string): { thb?: number; rub?: number } | null {
  const t = text.trim();
  const rub = t.match(/^(\d[\d\s.,]*)\s*(?:₽|р\.?|руб\w*)$/i);
  if (rub) { const n = num(rub[1]); return n ? { rub: Math.round(n) } : null; }
  const thb = t.match(/^(?:฿\s*)?(\d[\d\s.,]*)\s*(?:бат\w*|฿|thb)?$/i);
  if (thb) { const n = num(thb[1]); return n ? { thb: n } : null; }
  return null;
}
