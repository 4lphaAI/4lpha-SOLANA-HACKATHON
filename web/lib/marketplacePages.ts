export const marketplacePageSize = 12;
const marketplaceCatalogLimit = 18;
export const firstPageAprFloor = 0.03;

type Ranked = { strategy: string; market?: string; apr: number };

const featuredMarkets = {
  "neutral-carry": ["HYPE", "ETH"],
  grid: ["SOL", "HYPE"],
  regime: ["HYPE"],
  "futures-dca": ["HYPE", "BTC", "SOL", "BTC"],
};
export function marketplacePages<T extends Ranked>(entries: readonly T[], filtered = false): T[][] {
  const sorted = [...entries].sort((a,b) => b.apr - a.apr);
  const selected = new Set<T>();
  if (!filtered) {
    for (const [family, markets] of Object.entries(featuredMarkets)) {
      const floor = family === "neutral-carry" ? 0 : firstPageAprFloor;
      const eligible = sorted.filter(row => row.strategy === family && row.apr > floor);
      for (const market of markets) {
        const row = eligible.find(row => row.market === market && !selected.has(row))
          ?? eligible.find(row => !selected.has(row));
        if (row) selected.add(row);
      }
    }
  }
  for (const row of sorted) {
    if (selected.size >= marketplacePageSize) break;
    if (filtered || row.apr > firstPageAprFloor) selected.add(row);
  }
  const first = sorted.filter(row => selected.has(row));
  const second = sorted.filter(row => !selected.has(row) && (filtered || row.apr > firstPageAprFloor)).slice(0,marketplaceCatalogLimit - first.length);
  return second.length ? [first,second] : [first];
}
