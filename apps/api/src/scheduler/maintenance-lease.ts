const CANONICAL_LEASE_KEY = "canonical_maintenance_lease_until";
const RECOVERY_LEASE_KEY = "recovery_maintenance_lease_until";
const LEASE_RELEASE_RETRY_DELAY_MS = 250;

async function releaseCoreStateLease(
  db: D1Database,
  leaseKey: string,
  leaseValue: string,
  retryDelayMs = LEASE_RELEASE_RETRY_DELAY_MS,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // A delayed invocation must never release a newer owner's lease.
      await db.prepare(`DELETE FROM core_state WHERE key=? AND value=?`).bind(leaseKey, leaseValue).run();
      return;
    } catch (error) {
      if (attempt === 0) {
        if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        continue;
      }
      // The lease carries a TTL expiry backstop, so a transient D1 release failure should not crash the Worker.
      console.error({
        event: "maintenance_lease_release_error",
        lease_key: leaseKey,
        error:
          error instanceof Error
            ? { name: error.name, message: error.message }
            : { name: "UnknownError", message: String(error) },
      });
    }
  }
}

/**
 * Run at most one maintenance lane for `leaseKey` at a time. The expiring lease self-recovers
 * after Worker eviction, and the random token suffix prevents two callers in the same second
 * from colliding on release while keeping `CAST(value AS INTEGER)` equal to the expiry epoch.
 */
export async function withCoreStateLease(
  db: D1Database,
  leaseKey: string,
  run: () => Promise<void>,
  ttlSeconds = 5 * 60,
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + ttlSeconds;
  const leaseValue = `${expiresAt}:${crypto.randomUUID().slice(0, 8)}`;
  const claim = await db
    .prepare(
      `INSERT INTO core_state(key,value) VALUES(?1,?2)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value
       WHERE CAST(core_state.value AS INTEGER)<?3`,
    )
    .bind(leaseKey, leaseValue, now)
    .run();
  if (Number(claim.meta?.changes ?? claim.meta?.rows_written ?? 0) !== 1) return false;
  try {
    await run();
    return true;
  } finally {
    await releaseCoreStateLease(db, leaseKey, leaseValue);
  }
}

/** Run at most one canonical maintenance chain at a time. The expiring lease self-recovers after eviction. */
export function withCanonicalMaintenanceLease(
  db: D1Database,
  run: () => Promise<void>,
  ttlSeconds = 5 * 60,
): Promise<boolean> {
  return withCoreStateLease(db, CANONICAL_LEASE_KEY, run, ttlSeconds);
}

/** Run at most one recovery maintenance lane at a time so 1-59/2 ticks cannot stack on CORE_DB or RECOVERY_DB. */
export function withRecoveryMaintenanceLease(
  db: D1Database,
  run: () => Promise<void>,
  ttlSeconds = 15 * 60,
): Promise<boolean> {
  return withCoreStateLease(db, RECOVERY_LEASE_KEY, run, ttlSeconds);
}

/**
 * Fence a destructive canonical mutation (such as reorg rollback) against both scheduled maintenance lanes.
 * Acquires both leases in fixed order so callers never deadlock and releases the first if the second is busy.
 */
export async function withAllMaintenanceLeases(
  db: D1Database,
  run: () => Promise<void>,
  ttlSeconds = 15 * 60,
): Promise<boolean> {
  let ran = false;
  await withCanonicalMaintenanceLease(
    db,
    async () => {
      ran = await withRecoveryMaintenanceLease(db, run, ttlSeconds);
    },
    ttlSeconds,
  );
  return ran;
}
