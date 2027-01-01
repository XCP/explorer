/**
 * Emblem collections where one token id is every copy of a card (ERC-1155). Each copy has a vault of its
 * own, and the metadata names just one of them. That vault being emptied is one owner redeeming their copy
 * (the token is burned for it), so it says nothing about the copies sold since, and the token's name says
 * which card it is even when the one vault we can see is empty or has been sent other cards.
 */
import { getCoreState, getCoreStateStringArray, setCoreStateStatement } from "#api/indexer/core-state";

const KEY = "emblem_edition_contracts";

export async function editionContractsKnown(db: D1Database): Promise<boolean> {
  return (await getCoreState(db, KEY)) !== null;
}

/** Store the edition contracts and queue every vault of theirs that was judged as a single copy. */
export async function rememberEditionContracts(db: D1Database, contracts: readonly string[]): Promise<void> {
  const value = JSON.stringify(contracts);
  await db.batch([
    setCoreStateStatement(db, KEY, value),
    db
      .prepare(
        `INSERT INTO emblem_vault_contents_dirty(contract_id,token_id)
         SELECT vault.contract_id,vault.token_id FROM emblem_vaults vault
         WHERE vault.contract_id IN (SELECT address_id FROM address_dictionary
             WHERE address IN (SELECT value FROM json_each(?)))
           AND vault.btc_address_id IS NOT NULL
           AND (vault.cracked_at IS NOT NULL OR vault.vault_kind<>'single')
           AND NOT EXISTS (SELECT 1 FROM emblem_vault_contents_dirty queued
             WHERE queued.contract_id=vault.contract_id AND queued.token_id=vault.token_id)`,
      )
      .bind(value),
  ]);
}

export async function editionContractIds(db: D1Database): Promise<Set<number>> {
  const contracts = await getCoreStateStringArray(db, KEY);
  if (!contracts.length) return new Set();
  const { results } = await db
    .prepare(`SELECT address_id FROM address_dictionary WHERE address IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(contracts))
    .all<{ address_id: number }>();
  return new Set(results.map((row) => row.address_id));
}

/** The card each of these edition tokens is named for, by vault rowid. */
export async function editionCards(db: D1Database, rowids: readonly number[]): Promise<Map<number, string>> {
  if (!rowids.length) return new Map();
  const { results } = await db
    .prepare(
      `SELECT vault.rowid vault_rowid,asset.asset FROM emblem_vaults vault
       JOIN asset_dictionary asset ON asset.asset_id=vault.claimed_asset_id
       WHERE vault.rowid IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(rowids))
    .all<{ vault_rowid: number; asset: string }>();
  return new Map(results.map((row) => [row.vault_rowid, row.asset]));
}
