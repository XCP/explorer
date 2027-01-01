/**
 * GET /v2/card-market — the collectible card market across venues, and /v2/card-market/sales — every sale
 * as a compact plot. Both are built twice a day by card-market/refresh.ts and only read here.
 */
import { HTTPException } from "hono/http-exception";
import { CARD_MARKET_CACHE_KEY, CARD_MARKET_SALES_CACHE_KEY } from "#api/card-market/refresh";
import { one, primaryDatabase } from "#api/db";
import { router, type Ctx } from "#api/read/respond";

export const cardMarket = router();

const EDGE_SECONDS = 600;

async function serve(c: Ctx, key: string): Promise<Response> {
  const row = await one<{ body: string }>(
    primaryDatabase(c.env.CORE_DB),
    `SELECT body FROM cache WHERE key=? AND body<>''`,
    key,
  );
  if (!row) throw new HTTPException(503, { message: "Card market report is being built" });
  return c.body(row.body, 200, {
    "content-type": "application/json",
    "cache-control": `public, max-age=${EDGE_SECONDS}`,
    "access-control-allow-origin": "*",
  });
}

cardMarket.get("/v2/card-market", (c) => serve(c, CARD_MARKET_CACHE_KEY));
cardMarket.get("/v2/card-market/sales", (c) => serve(c, CARD_MARKET_SALES_CACHE_KEY));
