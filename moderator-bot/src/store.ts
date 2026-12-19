// Хранилище состояния бота: счётчики флуда, предупреждения, капчи и отложенные задачи.
// В Cloudflare — база D1 (src/d1Store.ts), локально и в тестах — память.

export interface Job { id: number; kind: string; data: Record<string, unknown> }

export interface GuardStore {
  /** Отмечает событие и возвращает число событий с этим ключом за окно (включая это) */
  hit(key: string, now: number, windowMs: number): Promise<number>;
  resetHits(key: string): Promise<void>;
  get<T>(key: string, now: number): Promise<T | null>;
  set(key: string, value: unknown, expiresAt: number): Promise<void>;
  del(key: string): Promise<void>;
  /** Несколько значений разом (для CRM): отсутствующие и просроченные ключи пропускаются */
  getMany<T>(keys: string[], now: number): Promise<Map<string, T>>;
  /** Записать много значений разом: в D1 это один пакет (на бесплатном тарифе не больше 50 запросов за вызов воркера) */
  setMany(entries: [key: string, value: unknown][], expiresAt: number): Promise<void>;
  /** Отложенная задача: удалить уведомление, выгнать не прошедшего капчу */
  addJob(runAt: number, kind: string, data: Record<string, unknown>): Promise<void>;
  /** Забирает (и удаляет) задачи, время которых наступило */
  takeDueJobs(now: number): Promise<Job[]>;
  /** Чистка старых записей, раз в несколько минут */
  cleanup(now: number): Promise<void>;
}

export class MemoryStore implements GuardStore {
  private hits = new Map<string, number[]>();
  private kv = new Map<string, { v: unknown; exp: number }>();
  private jobs: (Job & { runAt: number })[] = [];
  private seq = 0;

  async hit(key: string, now: number, windowMs: number) {
    const list = (this.hits.get(key) ?? []).filter(t => now - t < windowMs);
    list.push(now);
    this.hits.set(key, list);
    return list.length;
  }
  async resetHits(key: string) { this.hits.delete(key); }
  async get<T>(key: string, now: number) {
    const e = this.kv.get(key);
    if (!e || e.exp <= now) return null;
    return e.v as T;
  }
  async set(key: string, value: unknown, expiresAt: number) { this.kv.set(key, { v: value, exp: expiresAt }); }
  async del(key: string) { this.kv.delete(key); }
  async getMany<T>(keys: string[], now: number) {
    const out = new Map<string, T>();
    for (const k of keys) { const v = await this.get<T>(k, now); if (v !== null) out.set(k, v); }
    return out;
  }
  async setMany(entries: [string, unknown][], expiresAt: number) {
    for (const [k, v] of entries) await this.set(k, v, expiresAt);
  }
  async addJob(runAt: number, kind: string, data: Record<string, unknown>) {
    this.jobs.push({ id: ++this.seq, runAt, kind, data });
  }
  async takeDueJobs(now: number) {
    const due = this.jobs.filter(j => j.runAt <= now);
    this.jobs = this.jobs.filter(j => j.runAt > now);
    return due.map(({ id, kind, data }) => ({ id, kind, data }));
  }
  async cleanup(now: number) {
    for (const [k, e] of this.kv) if (e.exp <= now) this.kv.delete(k);
    const DAY = 24 * 3600_000;
    for (const [k, list] of this.hits) if (!list.some(t => now - t < DAY)) this.hits.delete(k);
  }
}
