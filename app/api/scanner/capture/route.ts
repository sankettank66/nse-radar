import { NextRequest, NextResponse } from "next/server";
import { connectDB } from "@/lib/mongodb";
import { ScannerSnapshot, ScannerEntry } from "@/lib/models/scanner-snapshot";
import { MarketSnapshot, RETENTION_DAYS } from "@/lib/models/market-snapshot";
import { PickLog } from "@/lib/models/pick-log";
import { extractSnapshotEntries } from "@/lib/api";
import { consolidateFutures, aggregateOptionsActivity } from "@/lib/nse-data";
import { enrichScannerData, computeConfluence } from "@/lib/scanner-engine";
import { fetchNseServer, NseUpstreamError } from "@/lib/nse/server";
import { computePicks, logPicksForSlot, updateTodayFollowups } from "@/lib/picks/server";
import { FOLLOWUP_SLOTS } from "@/lib/config/picks";
import {
  floorToSlot,
  formatISTTimeSlot,
  istDateKey,
  isMarketHoursIST,
} from "@/lib/ist";
import type {
  AllIndexRow,
  OISpurtsData,
  SnapshotDerivativesResponse,
  MostActiveUnderlyingEntry,
  SectorIndex,
} from "@/lib/types";
import type { EnrichedEntry } from "@/lib/scanner-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Snapshot collector. Vercel Hobby only runs cron once/day, so scheduling
 * is external (all idempotent per 5-min IST slot — overlapping triggers
 * from multiple schedulers are harmless):
 *   - cron-job.org (free): POST/GET every 5 min, 09:00–15:35 IST Mon–Fri,
 *     with `Authorization: Bearer <CRON_SECRET>`. Recommended primary.
 *   - GitHub Actions (.github/workflows/capture-snapshots.yml): fallback,
 *     may run several minutes late at peak times.
 *   - Browser tab kept open on /picks or /: TopPicks POSTs capture every
 *     5 min while the market is open (same-origin exemption below).
 *   - Manual POST (scripts/test-capture.mjs).
 *
 * If CRON_SECRET is set, cron callers must send it as
 * `Authorization: Bearer <secret>` or `x-cron-secret: <secret>`.
 * (Vercel Pro cron, if ever enabled, sends the Bearer token automatically.)
 *
 * Writes, per 5-minute IST slot (idempotent — re-runs in the same slot are
 * no-ops):
 *   1. MarketSnapshot — raw inputs for Phase 2+ baselines/signals.
 *   2. Legacy ScannerSnapshot/ScannerEntry — keeps /scanner/history and
 *      /scanner/leaderboard working unchanged.
 *
 * Refuses to persist STALE upstream data: a slot whose source datasets were
 * served from the proxy's stale cache is skipped with 502, because writing
 * yesterday's numbers under today's timestamp would poison every baseline.
 */

const HEADLINE_INDICES = new Set(["NIFTY 50", "NIFTY BANK", "INDIA VIX"]);

function isAuthorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true; // dev/local only — set CRON_SECRET in production
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const header = request.headers.get("x-cron-secret");
  if (bearer === secret || header === secret) return true;
  // Same-origin browser POST (dashboard kept open pings capture every 5 min
  // as a fallback scheduler — see components/top-picks.tsx). The endpoint is
  // idempotent per 5-min slot with upstream responses cached, so the abuse
  // surface of this exemption is one snapshot write per slot. GET (external
  // cron) still requires the secret.
  if (request.method === "POST") {
    const origin = request.headers.get("origin");
    if (origin) {
      try {
        return new URL(origin).host === request.nextUrl.host;
      } catch {
        return false;
      }
    }
  }
  return false;
}

function computeSummary(enriched: EnrichedEntry[]) {
  const longBuildup = enriched.filter((e) => e.quadrant === "long-buildup").length;
  const shortBuildup = enriched.filter((e) => e.quadrant === "short-buildup").length;
  const shortCovering = enriched.filter((e) => e.quadrant === "short-covering").length;
  const longUnwinding = enriched.filter((e) => e.quadrant === "long-unwinding").length;
  const rFactors = enriched.map((e) => e.rFactor);
  const avgR = rFactors.length > 0
    ? Math.round((rFactors.reduce((a, b) => a + b, 0) / rFactors.length) * 10) / 10
    : 0;
  const top5 = enriched.slice(0, 5).map((e) => e.symbol);

  return { totalStocks: enriched.length, longBuildup, shortBuildup, shortCovering, longUnwinding, avgRFactor: avgR, top5 };
}

function toEntryShape(e: EnrichedEntry, rank: number) {
  return {
    symbol: e.symbol,
    rank,
    qualityScore: e.qualityScore,
    rFactor: e.rFactor,
    quadrant: e.quadrant,
    confidence: e.confidence,
    pChange: e.pChange,
    volume: e.volume,
    turnover: e.turnover,
    openInterest: e.openInterest,
    changeInOI: e.changeInOI,
    volOiRatio: e.volOiRatio,
    hasSpurt: e.hasSpurt,
  };
}

type IndexRow = { index: string; current: number; pChange: number; open: number; high: number; low: number };

async function capture(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const now = new Date();
  if (!isMarketHoursIST(now)) {
    return NextResponse.json({ skipped: true, reason: "market closed" });
  }

  await connectDB();

  // Server-to-server fetches via the hardened client — no HTTP loopback
  // through our own /api/nse proxy (the old implementation did that).
  const [futuresR, spurtsR, mostActiveR, sectorsR, allIndicesR, callsR, putsR] =
    await Promise.all([
      fetchNseServer<SnapshotDerivativesResponse>("snapshot-derivatives-equity?index=futures"),
      fetchNseServer<OISpurtsData>("live-analysis-oi-spurts-underlyings"),
      fetchNseServer<{ data: MostActiveUnderlyingEntry[] }>("live-analysis-most-active-underlying"),
      fetchNseServer<SectorIndex[]>("heatmap-index?type=Sectoral%20Indices"),
      // Headline indices incl. INDIA VIX via allIndices (heatmap
      // type=Indices returns [] — verified 2026-12-17). Non-critical.
      fetchNseServer<AllIndexRow[] | { data?: AllIndexRow[] }>("allIndices").catch(() => null),
      fetchNseServer<SnapshotDerivativesResponse>("snapshot-derivatives-equity?index=calls-stocks-vol"),
      fetchNseServer<SnapshotDerivativesResponse>("snapshot-derivatives-equity?index=puts-stocks-vol"),
    ]);

  const critical = [futuresR, spurtsR, mostActiveR, sectorsR, callsR, putsR];
  if (critical.some((r) => r.meta.stale)) {
    return NextResponse.json(
      { skipped: true, reason: "stale upstream data — refusing to snapshot", code: "NSE_STALE" },
      { status: 502 },
    );
  }

  // Snapshot timestamp = when the freshest critical dataset was fetched,
  // floored to the 5-minute slot. Slot identity is what dedupes re-runs.
  const freshest = Math.max(...critical.map((r) => r.meta.fetchedAt));
  const slotStart = floorToSlot(new Date(freshest), 5);
  const date = istDateKey(slotStart);
  const timeSlot = formatISTTimeSlot(slotStart);

  const existing = await MarketSnapshot.findOne({ date, timeSlot }).select("_id").lean();
  if (existing) {
    return NextResponse.json({ skipped: true, reason: "slot already captured", date, timeSlot });
  }

  const futures = consolidateFutures(extractSnapshotEntries(futuresR.data));
  const optionsActivity = aggregateOptionsActivity(
    extractSnapshotEntries(callsR.data),
    extractSnapshotEntries(putsR.data),
  );

  const toIndexRows = (rows: SectorIndex[] | null | undefined): IndexRow[] =>
    (rows ?? []).map((s) => ({
      index: s.index,
      current: s.current,
      pChange: s.pChange,
      open: s.open,
      high: s.high,
      low: s.low,
    }));

  const allIdxRows: AllIndexRow[] = Array.isArray(allIndicesR?.data)
    ? allIndicesR.data
    : (allIndicesR?.data?.data ?? []);
  const headline: IndexRow[] = allIdxRows
    .filter((r) => r && HEADLINE_INDICES.has(r.index))
    .map((r) => ({
      index: r.index,
      current: r.last,
      pChange: r.percentChange,
      open: r.open,
      high: r.high,
      low: r.low,
    }));

  const marketDoc = {
    timestamp: slotStart,
    date,
    timeSlot,
    fetchedAt: {
      futures: futuresR.meta.fetchedAt,
      oiSpurts: spurtsR.meta.fetchedAt,
      mostActive: mostActiveR.meta.fetchedAt,
      sectors: sectorsR.meta.fetchedAt,
      optionsActivity: Math.max(callsR.meta.fetchedAt, putsR.meta.fetchedAt),
    },
    indices: headline,
    sectors: toIndexRows(sectorsR.data),
    futures,
    oiSpurts: spurtsR.data.data ?? [],
    optionsActivity: optionsActivity.map((o) => ({
      symbol: o.symbol,
      callVolume: o.callVolume,
      putVolume: o.putVolume,
      callPremTurnover: o.callPremTurnover,
      putPremTurnover: o.putPremTurnover,
    })),
    counts: {
      futures: futures.length,
      oiSpurts: spurtsR.data.data?.length ?? 0,
      optionsActivity: optionsActivity.length,
    },
    expireAt: new Date(slotStart.getTime() + RETENTION_DAYS * 24 * 60 * 60 * 1000),
  };
  let marketSnapshotId: string | null = null;
  try {
    const created = await MarketSnapshot.create(marketDoc);
    marketSnapshotId = String(created._id);
  } catch (err: unknown) {
    // Race with a concurrent trigger for the same slot — treat as duplicate.
    if (typeof err === "object" && err !== null && (err as { code?: number }).code === 11000) {
      return NextResponse.json({ skipped: true, reason: "slot already captured", date, timeSlot });
    }
    throw err;
  }

  // Legacy scanner collections (history/leaderboard pages). Upsert instead
  // of create: the old code threw on a second call within the same minute.
  const spurtsMap = new Map(spurtsR.data.data.map((s) => [s.symbol, s]));
  let enriched = enrichScannerData(futures, spurtsMap);
  enriched = computeConfluence(enriched, mostActiveR.data.data);
  const entries = enriched.map((e, i) => toEntryShape(e, i + 1));

  const legacy = await ScannerSnapshot.findOneAndUpdate(
    { date, timeSlot },
    {
      $set: {
        timestamp: slotStart,
        summary: computeSummary(enriched),
        entries,
      },
      $setOnInsert: { date, timeSlot },
    },
    { upsert: true, new: true },
  );
  await ScannerEntry.deleteMany({ date, timeSlot });
  await ScannerEntry.insertMany(
    entries.map((e) => ({ snapshotId: legacy._id, timestamp: slotStart, timeSlot, date, ...e })),
  );

  // Phase 6 hooks — never let validation logging fail the capture itself.
  let picksLogged = 0;
  let followupsUpdated = 0;
  try {
    // Log picks on the FIRST captured slot >= 09:20 (external schedulers can
    // run minutes late; exactly-09:20 triggering would miss the whole day).
    // Idempotent: only when no picks exist for the date yet.
    if (timeSlot >= "09:20") {
      const already = await PickLog.findOne({ date }).select("_id").lean();
      if (!already) {
        const payload = await computePicks(new Date(freshest));
        picksLogged = await logPicksForSlot(payload, date, "09:20");
      }
    }
    // Fill every follow-up whose target slot has passed and is still empty
    // (late runs still capture a usable, if slightly delayed, premium).
    const due = FOLLOWUP_SLOTS.filter((f) => timeSlot >= f.slot);
    if (due.length > 0) {
      const futuresMap = new Map(futures.map((f) => [f.symbol, f]));
      for (const f of due) {
        followupsUpdated += await updateTodayFollowups(f.key, futuresMap, freshest);
      }
    }
  } catch (err) {
    console.error("[capture] picks hook failed:", err);
  }

  return NextResponse.json({
    captured: true,
    date,
    timeSlot,
    marketSnapshotId,
    counts: marketDoc.counts,
    indices: headline.map((r) => r.index),
    picksLogged,
    followupsUpdated,
  });
}

export async function POST(request: NextRequest) {
  try {
    return await capture(request);
  } catch (error) {
    if (error instanceof NseUpstreamError) {
      return NextResponse.json(
        { error: error.message, code: error.code, upstreamStatus: error.upstreamStatus },
        { status: error.code === "NSE_RATE_LIMITED" ? 429 : 502 },
      );
    }
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

/** Vercel Cron issues GET requests. */
export async function GET(request: NextRequest) {
  return POST(request);
}
