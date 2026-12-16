import { connectDB } from "@/lib/mongodb";
import { MarketSnapshot } from "@/lib/models/market-snapshot";
import { PickLog, PICK_LOG_RETENTION_DAYS } from "@/lib/models/pick-log";
import { fetchNseServer } from "@/lib/nse/server";
import { fetchChainSummary, mapWithConcurrency } from "@/lib/nse/option-chain";
import { getBanList, getResultsTodaySymbols } from "@/lib/nse/reference-data";
import { extractSnapshotEntries } from "@/lib/api";
import {
  consolidateFutures,
  aggregateOptionsActivity,
  nearestExpiryDaysBySymbol,
} from "@/lib/nse-data";
import {
  floorToSlot,
  formatISTTimeSlot,
  istDateKey,
  istMinutesOfDay,
} from "@/lib/ist";
import {
  RANK_CONFIG,
  PICKS_DECISION_MINUTES_IST,
  type FollowupKey,
} from "@/lib/config/picks";
import {
  applyStage1Gates,
  applyStage2Gates,
  scoreCandidates,
  applyRankConfig,
  type BaselineStats,
  type ChainSummary,
  type PickContext,
  type PicksPayload,
  type ScoredPick,
  type SectorInfo,
  type UniverseRow,
} from "@/lib/picks/engine";
import type {
  AllIndexRow,
  OISpurtsData,
  SectorIndex,
  SectorStock,
  SnapshotDerivativesResponse,
} from "@/lib/types";

/**
 * Server assembly for the picks pipeline (Phases 2–5):
 * live NSE feeds → stage-1 gates → option chains for survivors →
 * stage-2 gates → normalized scoring → sector-aware Top-3.
 *
 * Every external dependency degrades visibly in `meta` (dbAvailable,
 * banAvailable, chainsAvailable, baselineDays) instead of failing the
 * whole page or silently pretending data exists.
 */

interface LeanFutures {
  symbol: string;
  lastPrice?: number;
  pChange?: number;
  volume?: number;
  turnover?: number;
  openInterest?: number;
  underlyingValue?: number;
}
interface LeanIndex {
  index?: string;
  current?: number;
  pChange?: number;
}
interface LeanSnapshot {
  date?: string;
  timeSlot?: string;
  futures?: LeanFutures[];
  indices?: LeanIndex[];
  optionsActivity?: { symbol: string; callPremTurnover?: number; putPremTurnover?: number }[];
}

const SAMPLE_SLOTS = ["09:15", "09:30", "10:00", "10:30", "11:30", "13:00", "15:00"];

function slotsAround(slot: string, span = 2): string[] {
  const [h, m] = slot.split(":").map(Number);
  const base = h * 60 + m;
  const out: string[] = [];
  for (let s = -span; s <= span; s++) {
    const t = base + s * 5;
    if (t < 0 || t >= 24 * 60) continue;
    out.push(`${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`);
  }
  return out;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function std(values: number[], mean: number): number | null {
  if (values.length < 2) return null;
  const variance = values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

interface BaselineLoad {
  baselines: Map<string, BaselineStats>;
  todayRangePct: Map<string, number>;
  prevSlot: Map<string, { openInterest: number; volume: number }>;
  prevPrevSlot: Map<string, { openInterest: number; volume: number }>;
  prevOptionsFlow: Map<string, { callPremTurnover: number; putPremTurnover: number }>;
  days: number;
  available: boolean;
}

async function loadBaselines(now: Date, currentSlot: string): Promise<BaselineLoad> {
  const empty: BaselineLoad = {
    baselines: new Map(),
    todayRangePct: new Map(),
    prevSlot: new Map(),
    prevPrevSlot: new Map(),
    prevOptionsFlow: new Map(),
    days: 0,
    available: false,
  };
  try {
    await Promise.race([
      connectDB(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("db timeout")), 3000)),
    ]);
  } catch {
    return empty;
  }

  const today = istDateKey(now);
  const around = slotsAround(currentSlot, 2);
  const sampleSlots = [...new Set([...around, ...SAMPLE_SLOTS])];

  const [priorDates, todayDocs] = await Promise.all([
    MarketSnapshot.aggregate<{ _id: string }>([
      { $match: { date: { $lt: today } } },
      { $group: { _id: "$date" } },
      { $sort: { _id: -1 } },
      { $limit: 20 },
    ]),
    MarketSnapshot.find({ date: today })
      .select("timeSlot futures.symbol futures.underlyingValue futures.openInterest futures.volume optionsActivity")
      .sort({ timeSlot: 1 })
      .lean(),
  ]).catch(() => [null, null] as const);
  if (!priorDates && !todayDocs) return empty;

  const dates = (priorDates ?? []).map((d) => d._id);
  const priorDocs = dates.length
    ? await MarketSnapshot.find({ date: { $in: dates }, timeSlot: { $in: sampleSlots } })
        .select("date timeSlot futures indices")
        .sort({ date: 1, timeSlot: 1 })
        .lean()
    : [];

  // --- today: range + previous slots -----------------------------------
  const todayRangePct = new Map<string, number>();
  {
    const loHi = new Map<string, { lo: number; hi: number }>();
    for (const doc of (todayDocs ?? []) as LeanSnapshot[]) {
      for (const f of doc.futures ?? []) {
        const v = f.underlyingValue;
        if (typeof v !== "number" || !(v > 0)) continue;
        const cur = loHi.get(f.symbol);
        if (!cur) loHi.set(f.symbol, { lo: v, hi: v });
        else {
          cur.lo = Math.min(cur.lo, v);
          cur.hi = Math.max(cur.hi, v);
        }
      }
    }
    for (const [sym, { lo, hi }] of loHi) {
      if (lo > 0) todayRangePct.set(sym, ((hi - lo) / lo) * 100);
    }
  }

  const sortedToday = [...((todayDocs ?? []) as LeanSnapshot[])].sort((a, b) =>
    (a.timeSlot ?? "").localeCompare(b.timeSlot ?? ""),
  );
  const toSlotMap = (doc: LeanSnapshot | undefined) => {
    const m = new Map<string, { openInterest: number; volume: number }>();
    for (const f of doc?.futures ?? []) {
      m.set(f.symbol, { openInterest: f.openInterest ?? 0, volume: f.volume ?? 0 });
    }
    return m;
  };
  const inWindow = sortedToday.filter((d) => (d.timeSlot ?? "") < currentSlot);
  const prevDoc = inWindow[inWindow.length - 1];
  const prevPrevDoc = inWindow[inWindow.length - 2];
  const prevSlot = toSlotMap(prevDoc);
  const prevPrevSlot = toSlotMap(prevPrevDoc);
  const prevOptionsFlow = new Map<string, { callPremTurnover: number; putPremTurnover: number }>();
  for (const o of prevDoc?.optionsActivity ?? []) {
    prevOptionsFlow.set(o.symbol, {
      callPremTurnover: o.callPremTurnover ?? 0,
      putPremTurnover: o.putPremTurnover ?? 0,
    });
  }

  // --- baselines from prior days ----------------------------------------
  const slotVolumes = new Map<string, number[]>(); // same-slot-window volumes
  const dayRanges = new Map<string, Map<string, number>>(); // date → symbol → range%
  const betaPairs = new Map<string, { x: number; y: number }[]>(); // symbol → [niftyRet, stockRet]

  const byDate = new Map<string, LeanSnapshot[]>();
  for (const doc of priorDocs as LeanSnapshot[]) {
    const arr = byDate.get(doc.date ?? "") ?? [];
    arr.push(doc);
    byDate.set(doc.date ?? "", arr);
  }

  for (const [date, docs] of byDate) {
    const sorted = [...docs].sort((a, b) => (a.timeSlot ?? "").localeCompare(b.timeSlot ?? ""));
    const loHi = new Map<string, { lo: number; hi: number }>();
    for (const doc of sorted) {
      const inAround = around.includes(doc.timeSlot ?? "");
      const niftyNow = doc.indices?.find((i) => i.index === "NIFTY 50")?.current;
      for (const f of doc.futures ?? []) {
        if (inAround && typeof f.volume === "number") {
          const arr = slotVolumes.get(f.symbol) ?? [];
          arr.push(f.volume);
          slotVolumes.set(f.symbol, arr);
        }
        const v = f.underlyingValue ?? f.lastPrice;
        if (typeof v === "number" && v > 0) {
          const cur = loHi.get(f.symbol);
          if (!cur) loHi.set(f.symbol, { lo: v, hi: v });
          else {
            cur.lo = Math.min(cur.lo, v);
            cur.hi = Math.max(cur.hi, v);
          }
        }
        void niftyNow;
      }
    }
    const ranges = new Map<string, number>();
    for (const [sym, { lo, hi }] of loHi) {
      if (lo > 0) ranges.set(sym, ((hi - lo) / lo) * 100);
    }
    dayRanges.set(date, ranges);

    // Beta pairs: consecutive sampled slots within the day.
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      const n0 = prev.indices?.find((x) => x.index === "NIFTY 50")?.current;
      const n1 = cur.indices?.find((x) => x.index === "NIFTY 50")?.current;
      if (!n0 || !n1 || n0 <= 0) continue;
      const prevBySym = new Map((prev.futures ?? []).map((f) => [f.symbol, f.underlyingValue ?? f.lastPrice]));
      for (const f of cur.futures ?? []) {
        const p0 = prevBySym.get(f.symbol);
        const p1 = f.underlyingValue ?? f.lastPrice;
        if (!p0 || !p1 || p0 <= 0) continue;
        const arr = betaPairs.get(f.symbol) ?? [];
        arr.push({ x: (n1 / n0 - 1) * 100, y: (p1 / p0 - 1) * 100 });
        betaPairs.set(f.symbol, arr);
      }
    }
  }

  const symbols = new Set([...slotVolumes.keys(), ...betaPairs.keys()]);
  for (const ranges of dayRanges.values()) for (const s of ranges.keys()) symbols.add(s);

  const baselines = new Map<string, BaselineStats>();
  for (const sym of symbols) {
    const vols = slotVolumes.get(sym) ?? [];
    const med = median(vols);
    const ranges: number[] = [];
    for (const perDay of dayRanges.values()) {
      const r = perDay.get(sym);
      if (r !== undefined) ranges.push(r);
    }
    let beta: number | null = null;
    const pairs = betaPairs.get(sym) ?? [];
    if (pairs.length >= 8) {
      const mx = pairs.reduce((a, p) => a + p.x, 0) / pairs.length;
      const my = pairs.reduce((a, p) => a + p.y, 0) / pairs.length;
      const denom = pairs.reduce((a, p) => a + (p.x - mx) ** 2, 0);
      if (denom > 0) {
        const b = pairs.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0) / denom;
        if (Number.isFinite(b) && b > 0 && b < 5) beta = Math.round(b * 100) / 100;
      }
    }
    baselines.set(sym, {
      slotVolumeMedian: med,
      slotVolumeStd: med !== null ? std(vols, med) : null,
      days: dates.length,
      avgDailyRangePct: median(ranges),
      beta,
    });
  }

  return {
    baselines,
    todayRangePct,
    prevSlot,
    prevPrevSlot,
    prevOptionsFlow,
    days: dates.length,
    available: true,
  };
}

function indexMap(rows: AllIndexRow[]): Map<string, { value: number; pChange: number }> {
  const m = new Map<string, { value: number; pChange: number }>();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (r && typeof r.index === "string") {
      m.set(r.index, { value: r.last, pChange: r.percentChange });
    }
  }
  return m;
}

export async function computePicks(now: Date = new Date()): Promise<PicksPayload> {
  const slotStart = floorToSlot(now, 5);
  const slot = formatISTTimeSlot(slotStart);
  const minutesIST = istMinutesOfDay(now);

  const [futuresR, spurtsR, sectorsR, allIndicesR, callsR, putsR] = await Promise.all([
    fetchNseServer<SnapshotDerivativesResponse>("snapshot-derivatives-equity?index=futures"),
    fetchNseServer<OISpurtsData>("live-analysis-oi-spurts-underlyings"),
    fetchNseServer<SectorIndex[]>("heatmap-index?type=Sectoral%20Indices"),
    fetchNseServer<AllIndexRow[] | { data?: AllIndexRow[] }>("allIndices"),
    fetchNseServer<SnapshotDerivativesResponse>("snapshot-derivatives-equity?index=calls-stocks-vol").catch(() => null),
    fetchNseServer<SnapshotDerivativesResponse>("snapshot-derivatives-equity?index=puts-stocks-vol").catch(() => null),
  ]);

  const stale = [futuresR, spurtsR, sectorsR, allIndicesR].some((r) => r.meta.stale);
  const asOf = new Date(Math.max(futuresR.meta.fetchedAt, spurtsR.meta.fetchedAt, sectorsR.meta.fetchedAt)).toISOString();

  const rawFutures = extractSnapshotEntries(futuresR.data);
  const futuresRows = consolidateFutures(rawFutures);
  const expiryDays = nearestExpiryDaysBySymbol(rawFutures, now);
  const spurtMap = new Map((Array.isArray(spurtsR.data?.data) ? spurtsR.data.data : []).map((s) => [s.symbol, s]));
  const futuresBySymbol = new Map(futuresRows.map((f) => [f.symbol, f]));

  const rows: UniverseRow[] = futuresRows.map((f) => {
    const sp = spurtMap.get(f.symbol);
    return {
      ...f,
      changeInOI: sp?.changeInOI ?? null,
      oiChangePct: sp?.avgInOI ?? null,
      daysToNearestExpiry: expiryDays.get(f.symbol) ?? null,
    };
  });

  // Sector constituents (server-cached 30 s upstream) → symbol→sectors + breadth.
  const sectorRows = Array.isArray(sectorsR.data) ? sectorsR.data : [];
  const constituentLists = await Promise.all(
    sectorRows.map((s) =>
      fetchNseServer<SectorStock[]>(
        `heatmap-symbols?type=Sectoral%20Indices&indices=${encodeURIComponent(s.index)}`,
      )
        .then((r) => (Array.isArray(r.data) ? r.data : []))
        .catch(() => [] as SectorStock[]),
    ),
  );
  const symbolSectors = new Map<string, string[]>();
  sectorRows.forEach((s, i) => {
    for (const st of constituentLists[i]) {
      const arr = symbolSectors.get(st.symbol) ?? [];
      if (!arr.includes(s.index)) arr.push(s.index);
      symbolSectors.set(st.symbol, arr);
    }
  });

  // allIndices returns { data: [...], timestamp, ... }, not a bare array.
  const allIndexRows: AllIndexRow[] = Array.isArray(allIndicesR.data)
    ? allIndicesR.data
    : (allIndicesR.data?.data ?? []);
  const headline = indexMap(allIndexRows);
  const nifty = headline.get("NIFTY 50") ?? null;
  const bankNifty = headline.get("NIFTY BANK") ?? null;
  const vix = headline.get("INDIA VIX") ?? null;

  const sectors: SectorInfo[] = sectorRows.map((s, i) => {
    const constituents = (constituentLists[i] ?? [])
      .map((c) => futuresBySymbol.get(c.symbol))
      .filter((f): f is NonNullable<typeof f> => Boolean(f));
    const dir = s.pChange >= 0 ? 1 : -1;
    const aligned = constituents.filter((f) => Math.sign(f.pChange) === dir).length;
    return {
      name: s.index,
      pChange: s.pChange,
      relVsNifty: nifty ? s.pChange - nifty.pChange : s.pChange,
      breadthPct: constituents.length ? Math.round((aligned / constituents.length) * 100) : null,
      constituents: constituents.length,
    };
  });

  const [ban, results, baselineLoad] = await Promise.all([
    getBanList(),
    getResultsTodaySymbols(now),
    loadBaselines(now, slot),
  ]);

  const optionsFlow = new Map<string, PickContext["optionsFlow"] extends Map<string, infer V> ? V : never>();
  if (callsR && putsR) {
    for (const o of aggregateOptionsActivity(extractSnapshotEntries(callsR.data), extractSnapshotEntries(putsR.data))) {
      optionsFlow.set(o.symbol, {
        callVolume: o.callVolume,
        putVolume: o.putVolume,
        callPremTurnover: o.callPremTurnover,
        putPremTurnover: o.putPremTurnover,
      });
    }
  }

  const ctx: PickContext = {
    niftyPChange: nifty?.pChange ?? null,
    bankNiftyPChange: bankNifty?.pChange ?? null,
    vix: vix?.value ?? null,
    vixPChange: vix?.pChange ?? null,
    sectors,
    symbolSectors,
    banSet: ban.symbols,
    banAvailable: ban.available,
    resultsSet: results.symbols,
    resultsAvailable: results.available,
    baselines: baselineLoad.baselines,
    prevSlot: baselineLoad.prevSlot,
    prevPrevSlot: baselineLoad.prevPrevSlot,
    optionsFlow,
    prevOptionsFlow: baselineLoad.prevOptionsFlow,
    chains: new Map(),
    todayRangePct: baselineLoad.todayRangePct,
  };

  const stage1 = applyStage1Gates(rows, ctx);

  // Option chains only for stage-1 survivors (cap by turnover).
  const chainCandidates = [...stage1.candidates]
    .sort((a, b) => b.row.turnover - a.row.turnover)
    .slice(0, RANK_CONFIG.maxChainFetches);
  const chainResults = await mapWithConcurrency(chainCandidates, RANK_CONFIG.chainConcurrency, (c) =>
    fetchChainSummary(c.row.symbol, c.row.underlyingValue || c.row.lastPrice, now),
  );
  const chains = new Map<string, ChainSummary>();
  chainCandidates.forEach((c, i) => chains.set(c.row.symbol, chainResults[i]));
  ctx.chains = chains;

  const stage2 = applyStage2Gates(stage1.candidates, chains);
  const scored = scoreCandidates(stage2.candidates, ctx);
  const ranked = applyRankConfig(scored);

  const advancingSectors = sectors.filter((s) => s.pChange > 0).length;
  const biasParts: string[] = [];
  if (nifty) biasParts.push(`Nifty ${nifty.pChange >= 0 ? "+" : ""}${nifty.pChange.toFixed(2)}%`);
  biasParts.push(`${advancingSectors}/${sectors.length} sectors up`);
  if (vix) biasParts.push(`VIX ${vix.pChange >= 0 ? "+" : ""}${vix.pChange.toFixed(2)}%`);
  const bias =
    nifty === null
      ? "index data unavailable"
      : nifty.pChange > 0.15
        ? `bullish lean — ${biasParts.join(" · ")}`
        : nifty.pChange < -0.15
          ? `bearish lean — ${biasParts.join(" · ")}`
          : `range-bound — ${biasParts.join(" · ")}`;

  const rejected = [...stage1.rejected, ...stage2.rejected];
  // De-duplicate by symbol, merging reasons.
  const rejectedMap = new Map<string, string[]>();
  for (const r of rejected) rejectedMap.set(r.symbol, [...(rejectedMap.get(r.symbol) ?? []), ...r.reasons]);

  return {
    asOf,
    slot,
    provisional: minutesIST < PICKS_DECISION_MINUTES_IST,
    stale,
    context: { nifty, bankNifty, vix, bias, sectors },
    picks: { CE: ranked.CE, PE: ranked.PE },
    benchmark: [
      ...ranked.rest.filter((p) => p.direction === "CE").sort((a, b) => b.score - a.score).slice(0, 10),
      ...ranked.rest.filter((p) => p.direction === "PE").sort((a, b) => b.score - a.score).slice(0, 10),
    ],
    restCount: ranked.rest.length,
    rejected: [...rejectedMap.entries()].map(([symbol, reasons]) => ({ symbol, reasons })),
    meta: {
      universe: rows.length,
      stage1Survivors: stage1.candidates.length,
      chainsAvailable: chainResults.filter((c) => c.available).length,
      chainsAttempted: chainCandidates.length,
      banAvailable: ban.available,
      banSource: ban.source,
      resultsAvailable: results.available,
      dbAvailable: baselineLoad.available,
      baselineDays: baselineLoad.days,
      baselineNote:
        baselineLoad.days >= 10
          ? "20-day same-slot baselines active"
          : `collecting baselines (${baselineLoad.days} prior day(s)) — relative-volume/OI-acceleration components stay unavailable until history builds`,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Phase 6: logging + follow-ups                                       */
/* ------------------------------------------------------------------ */

function expireDate(from: Date): Date {
  return new Date(from.getTime() + PICK_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

function toLogRow(pick: ScoredPick, rest: boolean) {
  const chain = pick.chain;
  return {
    direction: pick.direction,
    symbol: pick.row.symbol,
    sector: pick.sector?.name ?? null,
    rank: rest ? 0 : pick.rank,
    score: pick.score,
    quadrant: pick.quadrant,
    spotAtPick: pick.row.underlyingValue || pick.row.lastPrice,
    atmStrikeAtPick: chain?.atmStrike ?? null,
    atmPremiumAtPick:
      pick.direction === "CE" ? (chain?.cePremium ?? null) : (chain?.pePremium ?? null),
  };
}

/** Idempotently store today's 09:20 picks (+ next survivors as benchmark). */
export async function logPicksForSlot(payload: PicksPayload, date: string, timeSlot: string): Promise<number> {
  try {
    await connectDB();
  } catch {
    return 0;
  }
  const rows = [
    ...payload.picks.CE.map((p) => toLogRow(p, false)),
    ...payload.picks.PE.map((p) => toLogRow(p, false)),
    ...payload.benchmark.map((p) => toLogRow(p, true)),
  ];
  if (rows.length === 0) return 0;
  const expireAt = expireDate(new Date());
  let written = 0;
  for (const r of rows) {
    const res = await PickLog.updateOne(
      { date, timeSlot, direction: r.direction, symbol: r.symbol },
      { $setOnInsert: { ...r, date, timeSlot, expireAt } },
      { upsert: true },
    );
    if (res.upsertedCount > 0) written += 1;
  }
  return written;
}

export async function updateTodayFollowups(
  slotKey: FollowupKey,
  futuresBySymbol: Map<string, { underlyingValue: number; lastPrice: number }>,
  spot: number,
): Promise<number> {
  try {
    await connectDB();
  } catch {
    return 0;
  }
  const today = istDateKey(new Date());
  const logs = await PickLog.find({ date: today, [`followups.${slotKey}.ts`]: null }).lean();
  if (!logs.length) return 0;

  const results = await mapWithConcurrency(logs, RANK_CONFIG.chainConcurrency, async (log) => {
    const fut = futuresBySymbol.get(log.symbol as string);
    const spotNow = fut ? fut.underlyingValue || fut.lastPrice : null;
    let premium: number | null = null;
    let strike: number | null = null;
    if (spotNow) {
      const chain = await fetchChainSummary(log.symbol as string, spotNow, new Date());
      strike = chain.atmStrike;
      premium = log.direction === "CE" ? chain.cePremium : chain.pePremium;
    }
    return { id: log._id, spot: spotNow, premium, strike };
  });

  let updated = 0;
  for (const r of results) {
    if (r.spot === null) continue;
    await PickLog.updateOne(
      { _id: r.id },
      {
        $set: {
          [`followups.${slotKey}.spot`]: r.spot,
          [`followups.${slotKey}.premium`]: r.premium,
          [`followups.${slotKey}.strike`]: r.strike,
          [`followups.${slotKey}.ts`]: new Date(spot),
        },
      },
    );
    updated += 1;
  }
  return updated;
}

