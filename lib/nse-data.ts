import type { OptionsActivity, ScannerEntry, SnapshotDerivativeEntry } from "@/lib/types";

export const INDICES_FILTER = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "NIFTY NEXT 50", "MIDCAP NIFTY", "SENSEX"]);

export function consolidateFutures(entries: SnapshotDerivativeEntry[]): ScannerEntry[] {
  const map = new Map<string, SnapshotDerivativeEntry[]>();
  for (const e of entries) {
    if (e.instrumentType !== "FUTSTK" || INDICES_FILTER.has(e.underlying)) continue;
    const arr = map.get(e.underlying);
    if (arr) arr.push(e);
    else map.set(e.underlying, [e]);
  }

  const result: ScannerEntry[] = [];
  for (const [symbol, contracts] of map) {
    contracts.sort((a, b) => b.numberOfContractsTraded - a.numberOfContractsTraded);
    const top = contracts[0];
    result.push({
      symbol,
      lastPrice: top.lastPrice,
      pChange: top.pChange,
      volume: contracts.reduce((s, c) => s + c.numberOfContractsTraded, 0),
      turnover: contracts.reduce((s, c) => s + c.totalTurnover, 0),
      openInterest: contracts.reduce((s, c) => s + c.openInterest, 0),
      underlyingValue: top.underlyingValue,
    });
  }
  return result;
}

/**
 * Per-underlying CE/PE aggregates from the snapshot-derivatives
 * "calls-stocks-vol" / "puts-stocks-vol" feeds.
 *
 * Note: that feed carries CURRENT open interest per strike only — there is
 * no previous-OI field, so an OI *change* per strike cannot be derived from
 * a single snapshot. (components/signals.tsx previously exposed
 * callOIChg/putOIChg fields that were always 0 for exactly this reason.)
 * OI-change-by-strike becomes computable in Phase 3 by diffing consecutive
 * stored snapshots against each other.
 */
export type OptionsActivityRow = OptionsActivity & { symbol: string };

export function aggregateOptionsActivity(
  calls: SnapshotDerivativeEntry[],
  puts: SnapshotDerivativeEntry[],
): OptionsActivityRow[] {
  const map = new Map<string, OptionsActivityRow>();
  const blank = (symbol: string): OptionsActivityRow => ({
    symbol,
    callVolume: 0,
    putVolume: 0,
    callOIChg: 0,
    putOIChg: 0,
    callPremTurnover: 0,
    putPremTurnover: 0,
    callContracts: 0,
    putContracts: 0,
  });

  for (const c of calls) {
    const e = map.get(c.underlying) ?? blank(c.underlying);
    e.callVolume += c.numberOfContractsTraded;
    e.callPremTurnover += c.premiumTurnover;
    e.callContracts += 1;
    map.set(c.underlying, e);
  }
  for (const p of puts) {
    const e = map.get(p.underlying) ?? blank(p.underlying);
    e.putVolume += p.numberOfContractsTraded;
    e.putPremTurnover += p.premiumTurnover;
    e.putContracts += 1;
    map.set(p.underlying, e);
  }
  return [...map.values()];
}

const EXPIRY_RE = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/;
const MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

/** Parse an NSE expiry like "29-Dec-2026" (UTC midnight). Null if unparsable. */
export function parseNseExpiryDate(text: string | null | undefined): Date | null {
  if (!text) return null;
  const m = EXPIRY_RE.exec(text.trim());
  if (!m) return null;
  const month = MONTHS[m[2]];
  if (month === undefined) return null;
  return new Date(Date.UTC(Number(m[3]), month, Number(m[1])));
}

/**
 * Nearest expiry (in whole days from `from`) per underlying, across futures
 * contracts that actually traded. Phase 2 uses this to kill expiry-week
 * distortions; symbols with no parsable expiry are absent from the map.
 */
export function nearestExpiryDaysBySymbol(
  entries: SnapshotDerivativeEntry[],
  from: Date,
  instrumentType = "FUTSTK",
): Map<string, number> {
  const startOfDay = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const best = new Map<string, number>();
  for (const e of entries) {
    if (e.instrumentType !== instrumentType) continue;
    const expiry = parseNseExpiryDate(e.expiryDate);
    if (!expiry) continue;
    const days = Math.floor((expiry.getTime() - startOfDay) / 86_400_000);
    const cur = best.get(e.underlying);
    if (cur === undefined || days < cur) best.set(e.underlying, days);
  }
  return best;
}

export function formatTurnover(value: number): string {
  if (value >= 1_00_00_00_000) {
    return `${(value / 1_00_00_00_000).toFixed(2)}Cr`;
  }
  if (value >= 1_00_00_000) {
    return `${(value / 1_00_00_000).toFixed(2)}L`;
  }
  return value.toLocaleString("en-IN");
}
