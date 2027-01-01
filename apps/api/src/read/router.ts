/**
 * Explorer read API — serves the D1 Counterparty mirror as clean JSON for apps/web (and as a Counterparty-style
 * read mirror for any consumer). Composes the per-domain routers; the domains carry non-overlapping
 * path prefixes, so mount order is not significant. Balances already store raw + normalized, so no
 * divisibility joins are needed at read time.
 */
import { router } from "#api/read/respond";
import { edgeCache } from "#api/read/edge-cache";
import { stats } from "#api/read/stats";
import { assets } from "#api/read/assets";
import { addresses } from "#api/read/addresses";
import { chain } from "#api/read/chain";
import { emblem } from "#api/read/emblem";
import { firsts } from "#api/read/firsts";
import { vaults } from "#api/read/vaults";
import { exchanges } from "#api/read/exchanges";
import { trades } from "#api/read/trades";
import { mempool } from "#api/read/mempool";
import { tags } from "#api/read/tags";
import { radar } from "#api/read/radar";
import { cardMarket } from "#api/read/card-market";
import { candidates } from "#api/read/candidates";
import { markets } from "#api/read/markets";
import { years } from "#api/read/years";
import { utxos } from "#api/read/utxos";
import { prices } from "#api/read/prices";

export const read = router();

read.use("*", edgeCache);

read.route("/", stats);
read.route("/", assets);
read.route("/", addresses);
read.route("/", chain);
read.route("/", emblem);
read.route("/", firsts);
read.route("/", vaults);
read.route("/", exchanges);
read.route("/", trades);
read.route("/", mempool);
read.route("/", tags);
read.route("/", radar);
read.route("/", candidates);
read.route("/", cardMarket);
read.route("/", markets);
read.route("/", years);
read.route("/", utxos);
read.route("/", prices);
