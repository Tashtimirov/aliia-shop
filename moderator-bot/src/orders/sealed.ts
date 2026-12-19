// Перенос заказов без входа в CRM и без данных клиентов в открытом виде в репозитории.
// Воркер один раз создаёт пару ключей ECDH P-256: закрытый ключ хранится только в его базе D1,
// открытый отдаётся по /crm/sealkey. Файл заказов шифруется этим открытым ключом (ECDH + HKDF-SHA256 + AES-GCM)
// и кладётся в sealed-data.ts. Расшифровать его может только этот воркер; он переносит заказы один раз.
import type { GuardStore } from '../store.ts';
import { importOrders, type CrmDeps, type ImportOrder } from './crm.ts';
import { SEALED } from './sealed-data.ts';

const PRIV = 'crm:seal:priv', PUB = 'crm:seal:pub';
const LONG = 3650 * 24 * 3600_000;
const ALG = { name: 'ECDH', namedCurve: 'P-256' } as const;

const b64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

/** Открытый ключ воркера (JWK); при первом вызове пара создаётся и сохраняется в базе */
export async function sealKey(store: GuardStore, now: number): Promise<JsonWebKey> {
  const pub = await store.get<JsonWebKey>(PUB, now);
  if (pub && await store.get(PRIV, now)) return pub;
  const pair = await crypto.subtle.generateKey(ALG, true, ['deriveBits']) as CryptoKeyPair;
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey;
  const p = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey;
  await store.set(PRIV, priv, now + LONG);
  await store.set(PUB, p, now + LONG);
  return p;
}

/** Расшифровать конверт {epk, iv, ct} закрытым ключом воркера */
export async function openSealed(store: GuardStore, now: number, sealed: string): Promise<string> {
  const privJwk = await store.get<JsonWebKey>(PRIV, now);
  if (!privJwk) throw new Error('нет ключа');
  const env = JSON.parse(sealed) as { epk: JsonWebKey; iv: string; ct: string };
  const priv = await crypto.subtle.importKey('jwk', privJwk, ALG, false, ['deriveBits']);
  const epk = await crypto.subtle.importKey('jwk', env.epk, ALG, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: epk }, priv, 256);
  const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('aliia-crm-seal') },
    hk, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(env.iv) }, key, b64(env.ct));
  return new TextDecoder().decode(plain);
}

/** Один раз перенести зашифрованные заказы из sealed-data.ts. Возвращает итог или null, если делать нечего */
export async function runSealedImport(store: GuardStore, now: number, notify?: (text: string) => Promise<unknown>, sealed = SEALED) {
  if (!sealed) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sealed)));
  const flag = `crm:sealed2:${[...digest.slice(0, 8)].map(b => b.toString(16).padStart(2, '0')).join('')}`;
  if (await store.get(flag, now)) return null;
  // Не чаще раза в час при ошибке; после удачного переноса — больше никогда
  if (await store.get(`${flag}:try`, now)) return null;
  await store.set(`${flag}:try`, 1, now + 3600_000);
  const data = JSON.parse(await openSealed(store, now, sealed)) as { orders?: ImportOrder[] };
  const r = await importOrders({ store, now: () => now } as CrmDeps, data.orders ?? []);
  await store.set(flag, 1, now + LONG);
  if (r.added && notify) await notify(`📥 В CRM перенесено ${r.added} заказов из ваших переписок в Instagram. ${r.check} из них с пометкой ⚠️: сумма, статус или товары найдены автоматически и требуют проверки. Откройте CRM → Заказы → «⚠️ Проверить».`).catch(() => 0);
  return r;
}
