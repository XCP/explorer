-- /v2/trades?currency= had no index on currency, so a currency with few or no trades walked the whole ledger.
-- One index per filter shape: with a venue the pair seeks, without one the currency alone does, and both keep
-- newest-first order. The ledger held ~365k rows in January 2027, so this writes ~730k index rows once and
-- two more per new trade.
CREATE INDEX idx_trades_currency_time ON trades (currency, block_time DESC);

CREATE INDEX idx_trades_venue_currency_time ON trades (venue, currency, block_time DESC);
