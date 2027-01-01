-- Whether a reported recovery is known to be the owner's: its signatures were checked, or the network showed it.
ALTER TABLE recovery_attempts
ADD COLUMN owner_authorized INTEGER NOT NULL DEFAULT 0 CHECK (owner_authorized IN (0, 1));

-- Attempts the chain already vouches for. The rest are checked against their stored transaction as the work
-- queue reaches them.
UPDATE recovery_attempts
SET
  owner_authorized = 1
WHERE
  status = 'confirmed'
  OR status_reason = 'transaction-in-mempool';
