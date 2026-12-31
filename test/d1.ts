import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

/** Minimal D1 stand-in over node:sqlite, enough for the publisher and post queries. */
export function createD1() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'));
  const stmt = (sql: string, binds: unknown[] = []) => ({
    bind: (...b: unknown[]) => stmt(sql, b),
    async run() {
      const r = db.prepare(sql).run(...(binds as any[]));
      return { meta: { changes: Number(r.changes) } };
    },
    async first<T>() {
      return (db.prepare(sql).get(...(binds as any[])) ?? null) as T | null;
    },
    async all<T>() {
      return { results: db.prepare(sql).all(...(binds as any[])) as T[] };
    },
  });
  return {
    raw: db,
    prepare: (sql: string) => stmt(sql),
    async batch(list: any[]) {
      return Promise.all(list.map((s) => s.run()));
    },
  };
}
