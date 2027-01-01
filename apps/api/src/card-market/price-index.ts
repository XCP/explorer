/**
 * What cards are worth over time, from repeat sales. An average moves with WHICH cards happened to sell;
 * here each card is only ever compared with its own earlier price, then one level per quarter is fitted
 * to all of those changes at once.
 */
export interface PricedSale {
  assetId: number;
  quarter: number;
  usdEach: number;
}

const MIN_CHANGES_PER_QUARTER = 80;
const FIT_PASSES = 1_500;
const FIT_STEP = 0.6;
/** Caps how hard the closest-fitting changes pull, so the weights stay finite. */
const MIN_RESIDUAL = 0.05;

export const median = (values: readonly number[]): number =>
  values.length ? [...values].sort((a, b) => a - b)[values.length >> 1]! : 0;

interface Change {
  from: number;
  to: number;
  log: number;
  closeness: number;
}

/** One change per card between each pair of neighbouring quarters it sold in. */
function priceChanges(sales: readonly PricedSale[]): Change[] {
  const cards = new Map<number, Map<number, number[]>>();
  for (const sale of sales) {
    let quarters = cards.get(sale.assetId);
    if (!quarters) cards.set(sale.assetId, (quarters = new Map()));
    const prices = quarters.get(sale.quarter);
    if (prices) prices.push(Math.log(sale.usdEach));
    else quarters.set(sale.quarter, [Math.log(sale.usdEach)]);
  }
  const changes: Change[] = [];
  for (const quarters of cards.values()) {
    const points = [...quarters].map(([quarter, prices]) => ({ quarter, log: median(prices) }));
    points.sort((a, b) => a.quarter - b.quarter);
    for (let i = 1; i < points.length; i++) {
      const [before, after] = [points[i - 1]!, points[i]!];
      changes.push({
        from: before.quarter,
        to: after.quarter,
        log: after.log - before.log,
        closeness: 1 / Math.sqrt(after.quarter - before.quarter),
      });
    }
  }
  return changes;
}

/** Index level by quarter, base quarter = 100. Least absolute deviation, so a few wild resales
 * cannot move a quarter. Quarters with too few changes are left out. */
export function priceIndex(
  sales: readonly PricedSale[],
  baseQuarter: number,
  minChanges = MIN_CHANGES_PER_QUARTER,
): Map<number, number> {
  const changes = priceChanges(sales);
  const counts = new Map<number, number>();
  for (const { from, to } of changes) {
    counts.set(from, (counts.get(from) ?? 0) + 1);
    counts.set(to, (counts.get(to) ?? 0) + 1);
  }
  const quarters = [...counts.keys()].filter((quarter) => counts.get(quarter)! >= minChanges).sort((a, b) => a - b);
  const position = new Map(quarters.map((quarter, i) => [quarter, i]));
  const base = position.get(baseQuarter);
  if (base === undefined) return new Map();
  const fitted = changes.filter(({ from, to }) => position.has(from) && position.has(to));
  const from = Int32Array.from(fitted, (change) => position.get(change.from)!);
  const to = Int32Array.from(fitted, (change) => position.get(change.to)!);
  const level = new Float64Array(quarters.length);
  const weight = new Float64Array(quarters.length);
  const pull = new Float64Array(quarters.length);
  for (let pass = 0; pass < FIT_PASSES; pass++) {
    weight.fill(0);
    pull.fill(0);
    for (let i = 0; i < fitted.length; i++) {
      const [a, b, change] = [from[i]!, to[i]!, fitted[i]!];
      const residual = change.log - (level[b]! - level[a]!);
      const w = change.closeness / Math.max(MIN_RESIDUAL, Math.abs(residual));
      weight[a]! += w;
      weight[b]! += w;
      pull[a]! -= w * residual;
      pull[b]! += w * residual;
    }
    for (let i = 0; i < level.length; i++) if (weight[i]) level[i]! += (FIT_STEP * pull[i]!) / weight[i]!;
  }
  return new Map(quarters.map((quarter, i) => [quarter, 100 * Math.exp(level[i]! - level[base]!)]));
}
