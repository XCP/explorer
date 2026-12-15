-- Retire the paused graph-reputation edge subsystem.
-- Dropping the 25 graph_dirty_* triggers stops extra D1 write work on every canonical block ingest,
-- and dropping graph_edges / graph_seed / graph_dirty_pairs / graph_baseline reclaims >2M rows and
-- secondary index storage from xcpio-core.

DROP TRIGGER IF EXISTS graph_dirty_sends_insert;
DROP TRIGGER IF EXISTS graph_dirty_sends_delete;
DROP TRIGGER IF EXISTS graph_dirty_sends_update;

DROP TRIGGER IF EXISTS graph_dirty_order_matches_insert;
DROP TRIGGER IF EXISTS graph_dirty_order_matches_delete;
DROP TRIGGER IF EXISTS graph_dirty_order_matches_update;

DROP TRIGGER IF EXISTS graph_dirty_dispenses_insert;
DROP TRIGGER IF EXISTS graph_dirty_dispenses_delete;
DROP TRIGGER IF EXISTS graph_dirty_dispenses_update;

DROP TRIGGER IF EXISTS graph_dirty_dispensers_insert;
DROP TRIGGER IF EXISTS graph_dirty_dispensers_delete;
DROP TRIGGER IF EXISTS graph_dirty_dispensers_update;

DROP TRIGGER IF EXISTS graph_dirty_assets_insert;
DROP TRIGGER IF EXISTS graph_dirty_assets_delete;
DROP TRIGGER IF EXISTS graph_dirty_assets_update;

DROP TRIGGER IF EXISTS graph_dirty_balances_insert;
DROP TRIGGER IF EXISTS graph_dirty_balances_delete;
DROP TRIGGER IF EXISTS graph_dirty_balances_update;

DROP TRIGGER IF EXISTS graph_dirty_address_signals_insert;
DROP TRIGGER IF EXISTS graph_dirty_address_signals_delete;
DROP TRIGGER IF EXISTS graph_dirty_address_signals_update;

DROP TRIGGER IF EXISTS graph_dirty_curated_insert;
DROP TRIGGER IF EXISTS graph_dirty_curated_delete;
DROP TRIGGER IF EXISTS graph_dirty_curated_update;

DROP TRIGGER IF EXISTS graph_pair_enqueue;
DROP VIEW IF EXISTS graph_pair_event;
DROP VIEW IF EXISTS published_graph_edges;

DROP TABLE IF EXISTS graph_dirty_pairs;
DROP TABLE IF EXISTS graph_seed;
DROP TABLE IF EXISTS graph_baseline;
DROP TABLE IF EXISTS graph_edges;

DELETE FROM core_state WHERE key LIKE 'graph_%';
