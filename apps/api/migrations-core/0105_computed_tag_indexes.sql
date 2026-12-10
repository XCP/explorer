-- Partial indexes for computed-tag reconciliation in apps/api/src/indexer/tags.ts.
--
-- buildTags() runs 24 computed rules against address_signals (445k rows),
-- asset_signals (279k rows), and assets (279k rows). Previously, rules without
-- a matching partial index performed repeated full-table scans on every tick,
-- pushing buildTags() past 80-130s and preventing tags_rebuilt_blk (and the
-- downstream issuer/curated collection rebuilds) from completing.
--
-- Selectivity measured on production xcpio-core before adding each index:
--   address_signals (444,925 rows):
--     dex_trades >= 10       5,499 rows (1.2%)  -- also serves >= 100
--     is_btns_user = 1       5,379 rows (1.2%)
--     dispenses >= 5         4,508 rows (1.0%)
--     dividends >= 1           460 rows (0.1%)
--     assets_burned >= 3       239 rows (0.05%)
--     is_emblem_vault = 1   52,367 rows (11.8%)
--   asset_signals (279,131 rows):
--     holders >= 50          3,266 rows (1.2%)
--     last_trade_blk - first_trade_blk >= 43800   2,719 rows (1.0%)
--   assets (279,131 rows):
--     first_issuance_block_index < 470436  66,921 rows (24%, zero new writes)

CREATE INDEX IF NOT EXISTS idx_address_signals_dex_trades
  ON address_signals(dex_trades, address_id)
  WHERE dex_trades >= 10;

CREATE INDEX IF NOT EXISTS idx_address_signals_dispenses
  ON address_signals(dispenses, address_id)
  WHERE dispenses >= 5;

CREATE INDEX IF NOT EXISTS idx_address_signals_assets_burned
  ON address_signals(assets_burned, address_id)
  WHERE assets_burned >= 3;

CREATE INDEX IF NOT EXISTS idx_address_signals_dividends
  ON address_signals(dividends, address_id)
  WHERE dividends >= 1;

CREATE INDEX IF NOT EXISTS idx_address_signals_btns_user
  ON address_signals(address_id)
  WHERE is_btns_user = 1;

CREATE INDEX IF NOT EXISTS idx_address_signals_emblem_vault
  ON address_signals(address_id)
  WHERE is_emblem_vault = 1;

CREATE INDEX IF NOT EXISTS idx_asset_signals_broad
  ON asset_signals(holders, asset_id)
  WHERE holders >= 50;

CREATE INDEX IF NOT EXISTS idx_asset_signals_durable
  ON asset_signals(asset_id)
  WHERE last_trade_blk - first_trade_blk >= 43800;

CREATE INDEX IF NOT EXISTS idx_assets_first_issuance_early
  ON assets(first_issuance_block_index, asset_id)
  WHERE first_issuance_block_index < 470436;
