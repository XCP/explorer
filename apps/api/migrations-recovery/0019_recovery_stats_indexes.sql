-- Partial covering indexes for the daily recovery statistics refresh
-- (apps/api/src/recovery/stats.ts).
--
-- Without covering indexes, all four stats queries entered recovery_outputs via
-- idx_recovery_outputs_backstop (classification=?) and chased the PRIMARY KEY
-- (txid, vout) into the ~1.2 GB WITHOUT ROWID table (inline script_pubkey_hex,
-- recovery_key_hex, reason):
--
--   summary:      505k random PK lookups + TEMP B-TREE FOR count(DISTINCT) (~18.8s)
--   months:       505k random PK lookups + TEMP B-TREE FOR GROUP BY (~5.0s)
--   addresses:    505k random PK lookups + TEMP B-TREE FOR GROUP BY + ORDER BY (timed out hourly)
--   spentHeights: 236k random PK lookups + TEMP B-TREE FOR GROUP BY + count(DISTINCT)
--
-- Because recovery_outputs is WITHOUT ROWID with PRIMARY KEY (txid, vout),
-- secondary indexes automatically carry (txid, vout), so:
--
-- 1. idx_recovery_outputs_recoverable_stats covers summary, months, and
--    addresses completely, and its leading recovery_address eliminates the
--    505k-row GROUP BY temp B-tree in addresses.
-- 2. idx_recovery_outputs_spent_stats covers spentHeights completely, and its
--    leading spent_height eliminates both GROUP BY and ORDER BY temp B-trees.
--
-- Neither index includes chain_checked_at, so periodic re-verification
-- timestamp updates write zero entries to either index.
CREATE INDEX IF NOT EXISTS idx_recovery_outputs_recoverable_stats
  ON recovery_outputs(recovery_address, block_time, value_sats)
  WHERE classification = 'recoverable';

CREATE INDEX IF NOT EXISTS idx_recovery_outputs_spent_stats
  ON recovery_outputs(spent_height, spent_by_txid, value_sats)
  WHERE classification = 'spent' AND spent_height IS NOT NULL;
