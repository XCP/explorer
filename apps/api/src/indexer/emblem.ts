/**
 * Emblem Vault crawler. An Emblem Vault is an Ethereum NFT (ERC-1155/721) that wraps assets on another
 * chain; for Counterparty it backs a Bitcoin address that owns the wrapped card. We store only the three
 * facts we can verify — (contract, token_id, btc_address) — and derive "what's in the vault" from our
 * OWN Counterparty ledger, never Emblem's balance API.
 *
 * PRIMARY: Alchemy getNFTsForContract?withMetadata=true returns BOTH the uint256 token id AND the vault's
 * metadata (which embeds addresses:[{coin:'BTC',address}]). So one keyed, paginated call yields token_id +
 * btc_address together — no separate Emblem call, no Emblem rate-limit exposure.
 * FALLBACK (Alchemy down): Etherscan getLogs enumerates mint token ids; those are then resolved to a BTC
 * address via the keyless Emblem /meta (called WITH the SDK's x-api-key header to get the proper limit).
 *
 * Resumable per-contract pageKey/block cursor in indexer_state; bounded per step (cron + admin driven).
 */
import type { Env } from "#api/env";
import { fetchAlchemyContractNfts } from "#api/integrations/alchemy-nfts";
import { fetchEtherscanMintLogs } from "#api/integrations/etherscan-logs";
import { editionContractsKnown, rememberEditionContracts } from "#api/indexer/emblem-editions";
import { fetchEmblemCuratedCollections } from "#api/integrations/emblem-curated";
import { fetchEmblemMetadata } from "#api/integrations/emblem-metadata";
import {
  claimCoreMaintenance,
  getCoreState,
  getCoreStateStringArray,
  setCoreState,
  setCoreStateStatement,
} from "#api/indexer/core-state";

const TRANSFER_SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
const TRANSFER_BATCH = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";
const ZERO_TOPIC = "0x" + "0".repeat(64);
const ETHERSCAN_PAGE = 1000;
const RESOLVE_PER_STEP = 200;
const META_CONCURRENCY = 16;
const STATS_REFRESH_SECONDS = 24 * 60 * 60;

const hexToDec = (hex: string) => BigInt(hex).toString();
const pickBtc = (addrs: unknown): string | null => {
  if (!Array.isArray(addrs)) return null;
  const x = (addrs as Array<{ coin?: string; address?: string }>).find(
    (a) => (a?.coin === "BTC" || a?.coin === "Bitcoin") && typeof a?.address === "string" && a.address.startsWith("1"),
  );
  return x?.address ?? null;
};

// Legacy Emblem contracts of interest that aren't in /curated (early/Counterparty vaults). Add lowercased
// mainnet addresses here; they're merged with the live curated set. The is_emblem_vault join only
// labels addresses that actually appear in our Counterparty ledger, so a non-Counterparty contract here is harmless.
const LEGACY_CONTRACTS: string[] = [
  "0x82c7a8f707110f5fbb16184a5933e9f78a34c6ab", // Emblem Vault V4 (the main "emblem-vault" collection; ERC-721,
  // ~40k tokens incl. Rare Pepe). Alchemy metadata lacks addresses
  // here, so these resolve via /meta. Non-Counterparty vaults are filtered by the join.
  // emblem-vault-matic is on Polygon — needs a polygon-mainnet Alchemy endpoint (follow-up if Counterparty vaults exist there).
];

// Counterparty-bearing Emblem contracts (collectionChain 'xcp' / addressChain BTC / nativeAssets ⊇ XCP|BTC)
// from /curated, merged with the legacy set above.
async function counterpartyContracts(): Promise<{ contracts: string[]; editions: string[]; complete: boolean }> {
  const out = new Set<string>(LEGACY_CONTRACTS.map((a) => a.toLowerCase()));
  const editions = new Set<string>();
  try {
    const list = await fetchEmblemCuratedCollections();
    for (const c of list) {
      const na: string[] = c?.nativeAssets || [];
      const isCp =
        c?.collectionChain === "xcp" || c?.addressChain === "BTC" || na.includes("XCP") || na.includes("BTC");
      const address = c?.contracts?.["1"];
      if (!isCp || typeof address !== "string" || !address.startsWith("0x")) continue;
      out.add(address.toLowerCase());
      if (c.collectionType === "ERC1155") editions.add(address.toLowerCase());
    }
    return { contracts: [...out], editions: [...editions], complete: true };
  } catch {
    return { contracts: [...out], editions: [...editions], complete: false };
  }
}

// PRIMARY enumerate+resolve in one: token id + BTC address straight from Alchemy metadata.
async function enumAlchemy(
  key: string,
  contract: string,
  pageKey: string,
): Promise<{ rows: { id: string; btc: string | null }[]; cursor: string }> {
  const page = await fetchAlchemyContractNfts(key, contract, pageKey);
  const rows = page.nfts.map((nft) => ({ id: nft.tokenId, btc: pickBtc(nft.raw?.metadata?.addresses) }));
  return { rows, cursor: page.pageKey || "" };
}

// FALLBACK enumerate: Etherscan mint logs -> token ids only (BTC resolved later via /meta).
async function enumEtherscan(
  key: string,
  contract: string,
  fromBlock: number,
): Promise<{ ids: string[]; cursor: string }> {
  const ids = new Set<string>();
  let last = fromBlock;
  for (const topic0 of [TRANSFER_SINGLE, TRANSFER_BATCH]) {
    const logs = await fetchEtherscanMintLogs(key, contract, topic0, ZERO_TOPIC, fromBlock, ETHERSCAN_PAGE);
    for (const log of logs) {
      last = Math.max(last, parseInt(log.blockNumber, 16));
      const w = (log.data || "0x").slice(2).match(/.{64}/g) || [];
      if (topic0 === TRANSFER_SINGLE) ids.add(hexToDec("0x" + w[0]));
      else {
        const n = parseInt(w[2] || "0", 16);
        for (let i = 0; i < n; i++) ids.add(hexToDec("0x" + (w[3 + i] || "0")));
      }
    }
  }
  return { ids: [...ids], cursor: ids.size >= ETHERSCAN_PAGE ? String(last) : "" };
}

// Resolve a token id to its BTC address via keyless Emblem /meta (with the SDK's x-api-key header so we
// get the proper rate limit). Tri-state: ok=false = fetch failed/blank (retry); ok=true = valid record.
async function resolveBtc(tokenId: string): Promise<{ ok: boolean; btc: string | null }> {
  try {
    const metadata = await fetchEmblemMetadata(tokenId, {
      headers: { "x-api-key": "demo", "user-agent": "xcp.io-indexer" },
      acceptNotFound: false,
    });
    // A 200 is DEFINITIVE. Emblem's "not found" record for a bogus/burned token id has NO addresses[]; mark it
    // ok anyway (btc=null) so it drains as resolved. Otherwise those ~20k unresolvable ids sit at the front of
    // the `resolved=0 LIMIT 60` queue and get retried forever (the stall), starving real tokens behind them.
    return { ok: true, btc: pickBtc(metadata.addresses) };
  } catch {
    return { ok: false, btc: null };
  } // network/parse error -> retry later
}

export interface EmblemVaultIdentity {
  tokenId: string;
  contract: string;
  btcAddress: string | null;
  resolved: number;
  firstSeen: number | null;
}

export async function upsertEmblemVaultIdentities(db: D1Database, rows: EmblemVaultIdentity[]): Promise<void> {
  if (rows.length === 0) return;
  const addresses = [
    ...new Set(rows.flatMap((row) => [row.contract, row.btcAddress]).filter((value): value is string => value != null)),
  ];
  for (let index = 0; index < addresses.length; index += 80)
    await db.batch(
      addresses
        .slice(index, index + 80)
        .map((address) => db.prepare(`INSERT OR IGNORE INTO address_dictionary(address) VALUES(?)`).bind(address)),
    );
  for (let index = 0; index < rows.length; index += 80)
    await db.batch(
      rows.slice(index, index + 80).map((row) =>
        db
          .prepare(
            `INSERT INTO emblem_vaults(contract_id,token_id,btc_address_id,resolved,first_seen)
           VALUES((SELECT address_id FROM address_dictionary WHERE address=?),?,
             (SELECT address_id FROM address_dictionary WHERE address=?),?,?)
           ON CONFLICT(contract_id,token_id) DO UPDATE SET
             btc_address_id=COALESCE(excluded.btc_address_id,emblem_vaults.btc_address_id),
             resolved=MAX(emblem_vaults.resolved,excluded.resolved),
             first_seen=COALESCE(emblem_vaults.first_seen,excluded.first_seen)
           WHERE emblem_vaults.btc_address_id IS NOT COALESCE(excluded.btc_address_id,emblem_vaults.btc_address_id)
             OR emblem_vaults.resolved IS NOT MAX(emblem_vaults.resolved,excluded.resolved)
             OR emblem_vaults.first_seen IS NOT COALESCE(emblem_vaults.first_seen,excluded.first_seen)`,
          )
          .bind(row.contract, row.tokenId, row.btcAddress, row.resolved, row.firstSeen),
      ),
    );
}

/** One bounded, resumable crawl step: enumerate (+resolve) the active contract's next page via Alchemy;
 *  if Alchemy errors, enumerate token ids via Etherscan and drain them through /meta. Cron / admin driven. */
export async function crawlEmblemStep(env: Env): Promise<Record<string, unknown>> {
  const ak = (env as { ALCHEMY_KEY?: string }).ALCHEMY_KEY;
  const ek = (env as { ETHERSCAN_KEY?: string }).ETHERSCAN_KEY;
  const now = Math.floor(Date.now() / 1000);
  const out: Record<string, unknown> = { enumerated: 0, resolved: 0 };

  let contracts = await getCoreStateStringArray(env.CORE_DB, "emblem_contracts");
  const editionsKnown = await editionContractsKnown(env.CORE_DB);
  if (!contracts.length || !editionsKnown) {
    const discovered = await counterpartyContracts();
    if (!contracts.length) {
      contracts = discovered.contracts;
      if (discovered.complete) await setCoreState(env.CORE_DB, "emblem_contracts", JSON.stringify(contracts));
    }
    if (discovered.complete && !editionsKnown) await rememberEditionContracts(env.CORE_DB, discovered.editions);
  }

  if (contracts.length && (ak || ek)) {
    let ci = parseInt((await getCoreState(env.CORE_DB, "emblem_contract_idx")) || "0", 10);
    if (ci >= contracts.length) ci = 0;
    const contract = contracts[ci];
    const curKey = `emblem_cur_${contract}`;
    const cursor = (await getCoreState(env.CORE_DB, curKey)) || "";
    const usingEs = cursor.startsWith("es:");
    try {
      let nextCursor = "";
      if (ak && !usingEs) {
        let r: { rows: { id: string; btc: string | null }[]; cursor: string };
        try {
          r = await enumAlchemy(ak, contract, cursor);
          out.provider = "alchemy";
        } catch (e) {
          if (!ek) throw e;
          const es = await enumEtherscan(ek, contract, 0);
          out.provider = "etherscan(fallback)";
          r = { rows: es.ids.map((id) => ({ id, btc: null })), cursor: es.cursor ? "es:" + es.cursor : "" };
        }
        // Per row: if Alchemy metadata already gave the BTC address -> resolved=1; otherwise (legacy
        // contracts whose Alchemy metadata lacks addresses, or etherscan-fallback) -> resolved=0 so the
        // /meta pass fills it. Never mark resolved without an address.
        for (let i = 0; i < r.rows.length; i += 50) {
          const page = r.rows.slice(i, i + 50);
          await upsertEmblemVaultIdentities(
            env.CORE_DB,
            page.map((x) => ({ tokenId: x.id, contract, btcAddress: x.btc, resolved: x.btc ? 1 : 0, firstSeen: now })),
          );
        }
        out.enumerated = r.rows.length;
        nextCursor = r.cursor;
      } else if (ek) {
        const es = await enumEtherscan(ek, contract, parseInt(cursor.slice(3) || "0", 10));
        out.provider = "etherscan";
        for (let i = 0; i < es.ids.length; i += 50) {
          const ids = es.ids.slice(i, i + 50);
          await upsertEmblemVaultIdentities(
            env.CORE_DB,
            ids.map((id) => ({ tokenId: id, contract, btcAddress: null, resolved: 0, firstSeen: now })),
          );
        }
        out.enumerated = es.ids.length;
        nextCursor = es.cursor ? "es:" + es.cursor : "";
      }
      out.contract = contract;
      if (nextCursor) await setCoreState(env.CORE_DB, curKey, nextCursor);
      else {
        await setCoreState(env.CORE_DB, curKey, "");
        await setCoreState(env.CORE_DB, "emblem_contract_idx", String((ci + 1) % contracts.length));
        out.contract_done = true;
      }
    } catch (e) {
      out.enum_err = String(e).slice(0, 120);
    }
  } else if (!ak && !ek) out.enum_skipped = "no keys";

  // ---- RESOLVE leftovers (Etherscan-fallback rows or any unresolved) via /meta ----
  const rows = (
    await env.CORE_DB.prepare(
      `SELECT vault.token_id,contract.address contract FROM emblem_vaults vault
       JOIN address_dictionary contract ON contract.address_id=vault.contract_id
       WHERE vault.resolved=0 LIMIT ?`,
    )
      .bind(RESOLVE_PER_STEP)
      .all<{ token_id: string; contract: string }>()
  ).results;
  let resolved = 0;
  for (let i = 0; i < rows.length; i += META_CONCURRENCY) {
    const slice = rows.slice(i, i + META_CONCURRENCY);
    const res = await Promise.all(
      slice.map(async (r) => ({ id: r.token_id, contract: r.contract, ...(await resolveBtc(r.token_id)) })),
    );
    const done = res.filter((r) => r.ok);
    if (done.length) {
      await upsertEmblemVaultIdentities(
        env.CORE_DB,
        done.map((r) => ({ tokenId: r.id, contract: r.contract, btcAddress: r.btc, resolved: 1, firstSeen: null })),
      );
    }
    resolved += done.length;
  }
  out.resolved = resolved;
  return out;
}

/** Refresh the lifetime Emblem segmentation off the request path at most once per day. */
export async function maybeRefreshEmblemStats(env: Env): Promise<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1000);
  const last = Number((await getCoreState(env.CORE_DB, "emblem_stats_updated_at")) || 0);
  if (now - last < STATS_REFRESH_SECONDS) return { skipped: true, updated_at: last };

  const db = env.CORE_DB;
  if (!(await claimCoreMaintenance(db, "emblem_stats_retry_after", now, 3600))) return { skipped: true };
  // Traverse the vaults' indexed sends once. Many vaults can send to the same recipient.
  // Test vault membership after deduplicating the recipients, before counting each category.
  const result = await db.batch([
    db
      .prepare(
        `WITH vault AS MATERIALIZED (
         SELECT btc_address_id id,COUNT(*) n FROM emblem_vaults
         WHERE btc_address_id IS NOT NULL GROUP BY btc_address_id
       ), recipients AS MATERIALIZED (
         SELECT DISTINCT send.destination_id id FROM vault
         CROSS JOIN sends send ON send.source_id=vault.id WHERE send.destination_id IS NOT NULL
       ), recipient_counts AS (
         SELECT COUNT(*) total,COUNT(*) FILTER (WHERE EXISTS (
           SELECT 1 FROM emblem_vaults dest WHERE dest.btc_address_id=recipients.id
         )) revaulted FROM recipients
       ), holder_counts AS (
         SELECT COUNT(*) holders,COUNT(*) FILTER (
           WHERE is_emblem_vault=0 AND is_exchange=0 AND is_burn=0 AND is_deposit=0
         ) real_users FROM address_signals WHERE assets_held>0
       )
       INSERT INTO emblem_stats(id,vaults,funded,cracked_to_user,revaulted,depositors,all_holders,real_users,updated_at)
       SELECT 1,(SELECT COALESCE(SUM(n),0) FROM vault),
         (SELECT COUNT(*) FROM vault WHERE EXISTS (SELECT 1 FROM balances b
           WHERE b.address_id=vault.id AND b.address_id IS NOT NULL AND CAST(b.quantity AS INTEGER)>0)),
         total-revaulted,revaulted,
         (SELECT COUNT(DISTINCT send.source_id) FROM vault CROSS JOIN sends send ON send.destination_id=vault.id),
         holders,real_users,? FROM recipient_counts CROSS JOIN holder_counts WHERE 1
       ON CONFLICT(id) DO UPDATE SET vaults=excluded.vaults,funded=excluded.funded,
         cracked_to_user=excluded.cracked_to_user,revaulted=excluded.revaulted,depositors=excluded.depositors,
         all_holders=excluded.all_holders,real_users=excluded.real_users,updated_at=excluded.updated_at`,
      )
      .bind(now),
    setCoreStateStatement(db, "emblem_stats_updated_at", now),
  ]);
  return { refreshed: true, updated_at: now, rows_read: result[0].meta.rows_read };
}
