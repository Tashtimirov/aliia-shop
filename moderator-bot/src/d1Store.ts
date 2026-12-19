import type { GuardStore, Job } from './store.ts';

// Минимальные типы D1, чтобы не тянуть @cloudflare/workers-types
interface D1Stmt { bind(...v: unknown[]): D1Stmt; first<T>(): Promise<T | null>; all<T>(): Promise<{ results: T[] }>; run(): Promise<unknown> }
export interface D1Database { prepare(sql: string): D1Stmt; batch(stmts: D1Stmt[]): Promise<unknown[]>; exec(sql: string): Promise<unknown> }

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS hits (k TEXT NOT NULL, ts INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS hits_k ON hits (k, ts)',
  'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, run_at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS jobs_run_at ON jobs (run_at)',
];

/** Таблицы создаются сами при первом обращении: настраивать базу вручную не нужно */
export class D1Store implements GuardStore {
  private ready: Promise<unknown> | null = null;
  constructor(private db: D1Database) {}
  private init() {
    this.ready ??= this.db.batch(SCHEMA.map(s => this.db.prepare(s)));
    return this.ready;
  }
  async hit(key: string, now: number, windowMs: number) {
    await this.init();
    const [, row] = await this.db.batch([
      this.db.prepare('INSERT INTO hits (k, ts) VALUES (?, ?)').bind(key, now),
      this.db.prepare('SELECT COUNT(*) AS n FROM hits WHERE k = ? AND ts > ?').bind(key, now - windowMs),
    ]) as [unknown, { results: { n: number }[] }];
    return row.results[0]?.n ?? 1;
  }
  async resetHits(key: string) {
    await this.init();
    await this.db.prepare('DELETE FROM hits WHERE k = ?').bind(key).run();
  }
  async get<T>(key: string, now: number) {
    await this.init();
    const row = await this.db.prepare('SELECT v FROM kv WHERE k = ? AND exp > ?').bind(key, now).first<{ v: string }>();
    return row ? JSON.parse(row.v) as T : null;
  }
  async set(key: string, value: unknown, expiresAt: number) {
    await this.init();
    await this.db.prepare('INSERT OR REPLACE INTO kv (k, v, exp) VALUES (?, ?, ?)').bind(key, JSON.stringify(value), expiresAt).run();
  }
  async getMany<T>(keys: string[], now: number) {
    await this.init();
    const out = new Map<string, T>();
    for (let i = 0; i < keys.length; i += 90) { // у D1 лимит 100 параметров на запрос
      const part = keys.slice(i, i + 90);
      const { results } = await this.db.prepare(`SELECT k, v FROM kv WHERE exp > ? AND k IN (${part.map(() => '?').join(',')})`)
        .bind(now, ...part).all<{ k: string; v: string }>();
      for (const r of results) out.set(r.k, JSON.parse(r.v) as T);
    }
    return out;
  }
  async setMany(entries: [string, unknown][], expiresAt: number) {
    await this.init();
    for (let i = 0; i < entries.length; i += 500) {
      await this.db.batch(entries.slice(i, i + 500).map(([k, v]) =>
        this.db.prepare('INSERT OR REPLACE INTO kv (k, v, exp) VALUES (?, ?, ?)').bind(k, JSON.stringify(v), expiresAt)));
    }
  }
  async del(key: string) {
    await this.init();
    await this.db.prepare('DELETE FROM kv WHERE k = ?').bind(key).run();
  }
  async addJob(runAt: number, kind: string, data: Record<string, unknown>) {
    await this.init();
    await this.db.prepare('INSERT INTO jobs (run_at, kind, data) VALUES (?, ?, ?)').bind(runAt, kind, JSON.stringify(data)).run();
  }
  async takeDueJobs(now: number): Promise<Job[]> {
    await this.init();
    const { results } = await this.db.prepare('DELETE FROM jobs WHERE run_at <= ? RETURNING id, kind, data').bind(now)
      .all<{ id: number; kind: string; data: string }>();
    return results.map(r => ({ id: r.id, kind: r.kind, data: JSON.parse(r.data) }));
  }
  async cleanup(now: number) {
    await this.init();
    await this.db.batch([
      this.db.prepare('DELETE FROM hits WHERE ts < ?').bind(now - 24 * 3600_000),
      this.db.prepare('DELETE FROM kv WHERE exp <= ?').bind(now),
    ]);
  }
}
