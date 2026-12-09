-- Replace JSON array queues in core_state ('asset_supply_queue' and 'address_signals_queue')
-- with dedicated WITHOUT ROWID dirty tables matching asset_signal_dirty.
-- Reading, merging, and overwriting a JSON array in core_state drops concurrent enqueues when
-- canonical replay and maintenance lanes overlap; INSERT ... ON CONFLICT DO NOTHING and targeted
-- DELETE ... WHERE id IN (...) preserve every concurrent enqueue atomically.

CREATE TABLE asset_supply_dirty (
  asset_id INTEGER PRIMARY KEY
) WITHOUT ROWID;

CREATE TABLE address_signal_dirty (
  address_id INTEGER PRIMARY KEY
) WITHOUT ROWID;

INSERT OR IGNORE INTO asset_supply_dirty(asset_id)
SELECT CAST(item.value AS INTEGER)
FROM core_state state, json_each(state.value) item
WHERE state.key = 'asset_supply_queue'
  AND json_valid(state.value)
  AND item.type = 'integer'
  AND CAST(item.value AS INTEGER) > 0;

INSERT OR IGNORE INTO address_signal_dirty(address_id)
SELECT CAST(item.value AS INTEGER)
FROM core_state state, json_each(state.value) item
WHERE state.key = 'address_signals_queue'
  AND json_valid(state.value)
  AND item.type = 'integer'
  AND CAST(item.value AS INTEGER) > 0;

DELETE FROM core_state WHERE key IN ('asset_supply_queue', 'address_signals_queue');
