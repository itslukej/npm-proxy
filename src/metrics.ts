import type { DatabaseSync } from 'node:sqlite';

const COUNTERS = [
  ['requests_total', 'npm client requests received (excludes /health, /metrics, /-/stats)'],
  ['requests_served_total', 'npm client requests answered with a 2xx/3xx status'],
  ['metadata_requests_total', 'Package metadata requests received'],
  ['metadata_cache_hits_total', 'Upstream packument cache hits'],
  ['metadata_cache_misses_total', 'Upstream packument cache misses'],
  ['versions_blocked_total', 'Versions removed from metadata by the age policy'],
  ['tarballs_allowed_total', 'Tarball downloads allowed'],
  ['tarballs_blocked_total', 'Tarball downloads blocked by the age policy'],
  ['tarball_cache_hits_total', 'Tarballs served from the disk cache'],
  ['tarball_cache_misses_total', 'Tarballs fetched upstream because they were not in the disk cache'],
  ['upstream_errors_total', 'Upstream registry failures'],
] as const;

export type CounterName = (typeof COUNTERS)[number][0];

export class Metrics {
  private counts = new Map<CounterName, number>(COUNTERS.map(([name]) => [name, 0]));
  private db: DatabaseSync | null = null;
  /** When counting started: first ever start when persisted, else this process's start. */
  since = Date.now();

  /**
   * Load counters from (and later flush them to) a SQLite file, so totals
   * survive restarts. node:sqlite is imported lazily so deployments without
   * STATS_DB_PATH neither need Node 22.13+ nor see its ExperimentalWarning.
   */
  async persistTo(dbPath: string): Promise<void> {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)');
    db.prepare("INSERT OR IGNORE INTO counters (name, value) VALUES ('since', ?)").run(this.since);
    for (const row of db.prepare('SELECT name, value FROM counters').all()) {
      const name = row.name as CounterName | 'since';
      if (name === 'since') this.since = Number(row.value);
      else if (this.counts.has(name)) this.counts.set(name, Number(row.value));
    }
    this.db = db;
  }

  /** ponytail: absolute last-writer-wins; replicas sharing one file clobber each other, write deltas if that's needed. */
  flush(): void {
    if (!this.db) return;
    const upsert = this.db.prepare(
      'INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value',
    );
    this.db.exec('BEGIN');
    try {
      for (const [name, value] of this.counts) upsert.run(name, value);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.flush();
    this.db?.close();
    this.db = null;
  }

  inc(name: CounterName, by = 1): void {
    this.counts.set(name, (this.counts.get(name) ?? 0) + by);
  }

  get(name: CounterName): number {
    return this.counts.get(name) ?? 0;
  }

  snapshot(): Record<CounterName, number> {
    return Object.fromEntries(this.counts) as Record<CounterName, number>;
  }

  /** Render all counters in the Prometheus text exposition format. */
  render(): string {
    const lines: string[] = [];
    for (const [name, help] of COUNTERS) {
      const full = `npm_proxy_${name}`;
      lines.push(`# HELP ${full} ${help}`);
      lines.push(`# TYPE ${full} counter`);
      lines.push(`${full} ${this.counts.get(name) ?? 0}`);
    }
    return lines.join('\n') + '\n';
  }
}
