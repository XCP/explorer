/**
 * Typed D1 helpers — the one place query results acquire a type. Row/DTO shapes live in
 * @xcp/shared (wire contract) or next to the query that owns them; handlers should never
 * see an untyped `any` result again.
 */
export const q = <T>(db: D1Database, sql: string, ...binds: unknown[]): Promise<T[]> =>
  db
    .prepare(sql)
    .bind(...binds)
    .all<T>()
    .then((r) => r.results);

export const one = <T>(db: D1Database, sql: string, ...binds: unknown[]): Promise<T | null> =>
  db
    .prepare(sql)
    .bind(...binds)
    .first<T>();

type SessionCapableDatabase = {
  withSession?: (mode?: string) => unknown;
};

// D1Database.withSession() returns a D1DatabaseSession that does NOT expose withSession().
// Track the originating D1Database per session so route handlers can still open a "first-primary"
// session for cache coordination and fresh-asset lookups after the /v2/* read-replica middleware runs.
const sessionOrigins = new WeakMap<object, D1Database>();

export function bindReadReplicaSession(db: D1Database): D1Database {
  const root = sessionOrigins.get(db) ?? db;
  const capable = root as unknown as SessionCapableDatabase;
  if (typeof capable.withSession !== "function") return db;
  const session = capable.withSession("first-unconstrained") as D1Database;
  sessionOrigins.set(session, root);
  return session;
}

export function primaryDatabase(db: D1Database): D1Database {
  const root = sessionOrigins.get(db) ?? db;
  const capable = root as unknown as SessionCapableDatabase;
  return typeof capable.withSession === "function" ? (capable.withSession("first-primary") as D1Database) : root;
}

export function isD1Overloaded(error: unknown): boolean {
  return (
    error instanceof Error &&
    (/\bD1 (?:DB|database) is overloaded\b/i.test(error.message) ||
      (error.cause instanceof Error && /\bD1 (?:DB|database) is overloaded\b/i.test(error.cause.message)))
  );
}

export async function retryOverloadedRead<T>(query: () => Promise<T>): Promise<T> {
  // Large aggregates can fill a D1 resource window. Retry only the rejected read after that window.
  for (let attempt = 0; ; attempt++) {
    try {
      return await query();
    } catch (error) {
      if (attempt >= 2 || !(error instanceof Error) || !error.message.includes("overloaded")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 11000));
    }
  }
}
