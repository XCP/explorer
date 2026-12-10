/**
 * Soft-expire global reads derived from collection membership after a successful projection run.
 * Preserving non-empty bodies lets cached() serve STALE immediately and refresh via waitUntil instead
 * of forcing a cold singleFlight miss that returns 503 to concurrent callers.
 */
export async function invalidateCollectionReads(db: D1Database): Promise<D1Result> {
  const keys = `'tags:all','collections:profiles:v3','collection-candidates:chosen:2'`;
  const updated = await db
    .prepare(`UPDATE cache SET expires_at=unixepoch()-1,refreshing_until=0 WHERE key IN (${keys}) AND body<>''`)
    .run();
  await db.prepare(`DELETE FROM cache WHERE key IN (${keys}) AND body=''`).run();
  return updated;
}
