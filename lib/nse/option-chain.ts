import { fetchNseServer } from "@/lib/nse/server";
import { parseNseExpiryDate } from "@/lib/nse-data";
import type { OptionChainEquitiesResponse, OptionChainLeg } from "@/lib/types";
import type { ChainSummary } from "@/lib/picks/engine";

/**
 * Per-symbol option-chain summary for Phase 2/3 gates & signals.
 *
 * Reality check (probed 2026-12-17): after market hours this endpoint
 * returns `{}` — no records. During market hours it returns the full chain.
 * The parser therefore treats "no usable records" as `available: false`;
 * callers must degrade gracefully (components become unavailable), never
 * fabricate IV/spread/wall values.
 */

const EMPTY: ChainSummary = {
  available: false,
  atmStrike: null,
  cePremium: null,
  pePremium: null,
  ceIV: null,
  peIV: null,
  spreadPct: null,
  atmCeVolume: null,
  atmPeVolume: null,
  atmCeOI: null,
  atmPeOI: null,
  ceWallStrike: null,
  peWallStrike: null,
  straddlePct: null,
};

function num(v: number | undefined | null): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** IV arrives as percent (23.5) on some feeds, fraction (0.235) on others. */
function normalizeIV(v: number | undefined | null): number | null {
  const n = num(v);
  if (n === null || n <= 0) return null;
  return n < 2 ? n * 100 : n;
}

function spreadPctOf(leg: OptionChainLeg | undefined): number | null {
  const bid = num(leg?.bid);
  const ask = num(leg?.ask);
  if (bid === null || ask === null || bid <= 0 || ask <= 0) return null;
  const mid = (bid + ask) / 2;
  return mid > 0 ? ((ask - bid) / mid) * 100 : null;
}

export function parseChainSummary(
  raw: OptionChainEquitiesResponse,
  spotFallback: number,
  today: Date,
): ChainSummary {
  const data = raw?.records?.data ?? [];
  if (!Array.isArray(data) || data.length === 0) return EMPTY;

  const startOfDay = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const byExpiry = new Map<string, typeof data>();
  for (const rec of data) {
    if (!rec || typeof rec.strikePrice !== "number") continue;
    const key = rec.expiryDate ?? "";
    const arr = byExpiry.get(key) ?? [];
    arr.push(rec);
    byExpiry.set(key, arr);
  }
  if (byExpiry.size === 0) return EMPTY;

  // Nearest expiry that is today or later (skip expired series still listed).
  const expiries = [...byExpiry.keys()]
    .map((key) => ({ key, date: parseNseExpiryDate(key) }))
    .filter((x) => x.date && x.date.getTime() >= startOfDay)
    .sort((a, b) => a.date!.getTime() - b.date!.getTime());
  const chosenKey = expiries[0]?.key ?? [...byExpiry.keys()][0];
  const rows = [...(byExpiry.get(chosenKey) ?? [])].sort((a, b) => a.strikePrice - b.strikePrice);
  if (rows.length === 0) return EMPTY;

  const spot = num(raw.records?.underlyingValue) ?? spotFallback;
  if (!spot || spot <= 0) return EMPTY;

  let atmIdx = 0;
  let bestDist = Infinity;
  rows.forEach((r, i) => {
    const d = Math.abs(r.strikePrice - spot);
    if (d < bestDist) {
      bestDist = d;
      atmIdx = i;
    }
  });
  const atm = rows[atmIdx];
  const band = rows.slice(Math.max(0, atmIdx - 2), Math.min(rows.length, atmIdx + 3));

  const sumBand = (leg: "CE" | "PE", field: "totalTradedVolume" | "openInterest") => {
    let total = 0;
    let seen = false;
    for (const r of band) {
      const v = num(r[leg]?.[field]);
      if (v !== null) {
        total += v;
        seen = true;
      }
    }
    return seen ? total : null;
  };

  const maxOiStrike = (leg: "CE" | "PE", above: boolean) => {
    let bestStrike: number | null = null;
    let bestOI = -1;
    for (const r of rows) {
      if (above && r.strikePrice < atm.strikePrice) continue;
      if (!above && r.strikePrice > atm.strikePrice) continue;
      const oi = num(r[leg]?.openInterest);
      if (oi !== null && oi > bestOI) {
        bestOI = oi;
        bestStrike = r.strikePrice;
      }
    }
    return bestStrike;
  };

  const cePremium = num(atm.CE?.lastPrice);
  const pePremium = num(atm.PE?.lastPrice);
  const straddlePct =
    cePremium !== null && pePremium !== null ? ((cePremium + pePremium) / spot) * 100 : null;

  const summary: ChainSummary = {
    available: true,
    atmStrike: atm.strikePrice,
    cePremium,
    pePremium,
    ceIV: normalizeIV(atm.CE?.impliedVolatility),
    peIV: normalizeIV(atm.PE?.impliedVolatility),
    spreadPct: spreadPctOf(atm.CE) ?? spreadPctOf(atm.PE),
    atmCeVolume: sumBand("CE", "totalTradedVolume"),
    atmPeVolume: sumBand("PE", "totalTradedVolume"),
    atmCeOI: sumBand("CE", "openInterest"),
    atmPeOI: sumBand("PE", "openInterest"),
    ceWallStrike: maxOiStrike("CE", true),
    peWallStrike: maxOiStrike("PE", false),
    straddlePct,
  };
  return summary;
}

export async function fetchChainSummary(symbol: string, spot: number, today: Date): Promise<ChainSummary> {
  try {
    const { data, meta } = await fetchNseServer<OptionChainEquitiesResponse>(
      `option-chain-equities?symbol=${encodeURIComponent(symbol)}`,
    );
    if (meta.stale) return EMPTY;
    return parseChainSummary(data, spot, today);
  } catch {
    return EMPTY;
  }
}

/** Run async fns over items with a concurrency cap (chain fetches). */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length || 1)) }, worker));
  return out;
}
