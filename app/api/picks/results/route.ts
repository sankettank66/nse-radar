import { NextResponse } from "next/server";
import { connectDB } from "@/lib/mongodb";
import { MarketSnapshot } from "@/lib/models/market-snapshot";
import { PickLog } from "@/lib/models/pick-log";
import { FOLLOWUP_SLOTS, type FollowupKey } from "@/lib/config/picks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/picks/results — Phase 6 validation.
 *
 * For every logged 09:20 pick day: direction-signed spot return from pick
 * to 11:30 (fallback: latest available follow-up), hit = signed return > 0.
 * Premium returns are reported only where premiums were actually captured
 * (live chain at follow-up time); spot returns are recovered from stored
 * snapshots when the live follow-up was missed.
 */

interface LogLean {
  date?: string;
  direction?: string;
  symbol?: string;
  sector?: string | null;
  rank?: number;
  score?: number;
  spotAtPick?: number;
  atmPremiumAtPick?: number | null;
  followups?: Partial<Record<FollowupKey, { spot?: number | null; premium?: number | null } | null>>;
}

interface EntryResult {
  date: string;
  direction: "CE" | "PE";
  symbol: string;
  sector: string | null;
  rank: number;
  score: number | null;
  spotReturnPct: number | null; // direction-signed, to latest follow-up
  premiumReturnPct: number | null;
  followupSlot: string | null;
}

function signedReturn(entry: LogLean, laterSpot: number | null): number | null {
  if (!entry.spotAtPick || laterSpot === null || !(entry.spotAtPick > 0)) return null;
  const raw = ((laterSpot - entry.spotAtPick) / entry.spotAtPick) * 100;
  return Math.round((entry.direction === "PE" ? -raw : raw) * 100) / 100;
}

export async function GET() {
  try {
    await connectDB();
  } catch (err) {
    return NextResponse.json({ error: `database unavailable: ${String(err)}`, code: "DB_UNAVAILABLE" }, { status: 503 });
  }

  const logs = (await PickLog.find({}).sort({ date: -1, direction: 1, rank: 1 }).lean()) as LogLean[];
  if (logs.length === 0) {
    return NextResponse.json({ days: [], summary: null, note: "No 09:20 picks logged yet. Picks are logged by the snapshot collector at the 09:20 slot (market days only)." });
  }

  const dates = [...new Set(logs.map((l) => l.date!).filter(Boolean))];
  const snapshots = await MarketSnapshot.find({ date: { $in: dates } })
    .select("date timeSlot futures.symbol futures.underlyingValue futures.lastPrice")
    .sort({ date: 1, timeSlot: 1 })
    .lean();

  // date → timeSlot → symbol → spot
  const spotAt = new Map<string, Map<string, Map<string, number>>>();
  for (const doc of snapshots as { date?: string; timeSlot?: string; futures?: { symbol: string; underlyingValue?: number; lastPrice?: number }[] }[]) {
    if (!doc.date || !doc.timeSlot) continue;
    const bySlot = spotAt.get(doc.date) ?? new Map();
    const bySym = bySlot.get(doc.timeSlot) ?? new Map<string, number>();
    for (const f of doc.futures ?? []) {
      const v = f.underlyingValue ?? f.lastPrice;
      if (typeof v === "number" && v > 0) bySym.set(f.symbol, v);
    }
    bySlot.set(doc.timeSlot, bySym);
    spotAt.set(doc.date, bySlot);
  }

  const spotFor = (date: string, symbol: string, targetSlot: string): { spot: number; slot: string } | null => {
    const bySlot = spotAt.get(date);
    if (!bySlot) return null;
    const candidates = [...bySlot.keys()].filter((s) => s >= targetSlot).sort();
    for (const slot of candidates) {
      const v = bySlot.get(slot)?.get(symbol);
      if (v) return { spot: v, slot };
    }
    return null;
  };

  const entries: EntryResult[] = logs.map((log) => {
    // Latest available follow-up, preferring the logged live capture,
    // falling back to stored snapshots.
    let spotReturnPct: number | null = null;
    let premiumReturnPct: number | null = null;
    let followupSlot: string | null = null;
    for (let i = FOLLOWUP_SLOTS.length - 1; i >= 0; i--) {
      const { slot, key } = FOLLOWUP_SLOTS[i];
      const logged = log.followups?.[key];
      const snapshotSpot = spotFor(log.date!, log.symbol!, slot);
      const laterSpot = logged?.spot ?? snapshotSpot?.spot ?? null;
      if (laterSpot !== null && spotReturnPct === null) {
        spotReturnPct = signedReturn(log, laterSpot);
        followupSlot = logged?.spot ? slot : (snapshotSpot?.slot ?? slot);
      }
      if (logged?.premium !== null && logged?.premium !== undefined && log.atmPremiumAtPick && log.atmPremiumAtPick > 0 && logged.premium > 0) {
        const raw = ((logged.premium - log.atmPremiumAtPick) / log.atmPremiumAtPick) * 100;
        premiumReturnPct = Math.round(raw * 100) / 100;
      }
      if (spotReturnPct !== null && premiumReturnPct !== null) break;
    }
    return {
      date: log.date!,
      direction: (log.direction === "PE" ? "PE" : "CE") as "CE" | "PE",
      symbol: log.symbol!,
      sector: log.sector ?? null,
      rank: log.rank ?? 0,
      score: log.score ?? null,
      spotReturnPct,
      premiumReturnPct,
      followupSlot,
    };
  });

  const summarize = (rows: EntryResult[]) => {
    const withSpot = rows.filter((r) => r.spotReturnPct !== null);
    const withPrem = rows.filter((r) => r.premiumReturnPct !== null);
    const avg = (xs: (number | null)[]) => {
      const vals = xs.filter((x): x is number => x !== null);
      return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100 : null;
    };
    return {
      picks: rows.length,
      evaluated: withSpot.length,
      hitRatePct: withSpot.length
        ? Math.round((withSpot.filter((r) => (r.spotReturnPct ?? 0) > 0).length / withSpot.length) * 1000) / 10
        : null,
      avgSpotReturnPct: avg(withSpot.map((r) => r.spotReturnPct)),
      avgPremiumReturnPct: avg(withPrem.map((r) => r.premiumReturnPct)),
    };
  };

  const days = dates
    .map((date) => ({
      date,
      CE: summarize(entries.filter((e) => e.date === date && e.direction === "CE" && e.rank >= 1)),
      PE: summarize(entries.filter((e) => e.date === date && e.direction === "PE" && e.rank >= 1)),
      rest: summarize(entries.filter((e) => e.date === date && e.rank === 0)),
      entries: entries.filter((e) => e.date === date),
    }))
    .sort((a, b) => b.date.localeCompare(a.date));

  const summary = {
    CE: summarize(entries.filter((e) => e.direction === "CE" && e.rank >= 1)),
    PE: summarize(entries.filter((e) => e.direction === "PE" && e.rank >= 1)),
    rest: summarize(entries.filter((e) => e.rank === 0)),
  };

  return NextResponse.json({ days, summary, totalLogged: entries.length });
}
