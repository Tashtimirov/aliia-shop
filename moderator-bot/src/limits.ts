// Счётчики в памяти: флуд, повторы, предупреждения. После перезапуска обнуляются, это нормально.

export class SlidingCounter {
  private hits = new Map<string, number[]>();
  constructor(private windowMs: number) {}
  /** Отмечает событие и возвращает, сколько их было в окне (включая это) */
  hit(key: string, now: number): number {
    const list = (this.hits.get(key) ?? []).filter(t => now - t < this.windowMs);
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 5000) this.prune(now);
    return list.length;
  }
  reset(key: string) { this.hits.delete(key); }
  private prune(now: number) {
    for (const [k, list] of this.hits) if (!list.some(t => now - t < this.windowMs)) this.hits.delete(k);
  }
}

export class Strikes {
  private map = new Map<string, { count: number; at: number }>();
  /** Предупреждения сгорают через сутки без нарушений */
  constructor(private ttlMs = 24 * 3600_000) {}
  add(key: string, now: number): number {
    const prev = this.map.get(key);
    const count = prev && now - prev.at < this.ttlMs ? prev.count + 1 : 1;
    this.map.set(key, { count, at: now });
    return count;
  }
  reset(key: string) { this.map.delete(key); }
}
