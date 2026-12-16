import { GATE_CONFIG, SIGNAL_WEIGHTS, RANK_CONFIG, type SignalKey } from "@/lib/config/picks";

/**
 * Pure pick engine (Phases 2–5): hard gates → quadrant → sector confluence
 * → percentile-normalized weighted score → Top-3 per direction.
 *
 * Design rules enforced here:
 *   - Every input is a percentile rank within its direction pool (or a
 *     winsorized z-score fed into a percentile). No raw ratios ever reach
 *     the score, so tiny-base explosions cannot dominate.
 *   - A missing signal (null) is excluded and weights renormalize; it is
 *     never silently treated as 0 or 50.
 *   - Every rejection carries human-readable reasons for the UI.
 */

export type Direction = "CE" | "PE";
export type Quadrant = "long-buildup" | "short-buildup" | "short-covering" | "long-unwinding";

export interface UniverseRow {
  symbol: string;
  lastPrice: number;
  pChange: number;
  volume: number;
  turnover: number;
  openInterest: number;
  underlyingValue: number;
  /** OI change vs previous trading day (OI-spurts feed), contracts. */
  changeInOI: number | null;
  /** OI % change vs previous trading day (OI-spurts `avgInOI`), signed. */
  oiChangePct: number | null;
  daysToNearestExpiry: number | null;
}

export interface BaselineStats {
  /** Same-time-of-day cumulative volume: median/std across prior days. */
  slotVolumeMedian: number | null;
  slotVolumeStd: number | null;
  /** Prior days contributing to the same-slot baseline. */
  days: number;
  /** Mean daily range % across the baseline window (from stored snapshots). */
  avgDailyRangePct: number | null;
  /** OLS beta of stock slot-returns vs Nifty slot-returns; null → use 1. */
  beta: number | null;
}

export interface ChainSummary {
  available: boolean;
  atmStrike: number | null;
  cePremium: number | null;
  pePremium: number | null;
  ceIV: number | null;
  peIV: number | null;
  /** (ask−bid)/mid % at ATM, trade side; null when bid/ask absent. */
  spreadPct: number | null;
  /** Contracts traded at ATM±2 strikes on each side. */
  atmCeVolume: number | null;
  atmPeVolume: number | null;
  atmCeOI: number | null;
  atmPeOI: number | null;
  /** Highest-OI CE strike above spot / PE strike below spot. */
  ceWallStrike: number | null;
  peWallStrike: number | null;
  /** (ATM CE + ATM PE premium) / spot — the straddle-implied move %. */
  straddlePct: number | null;
}

export interface SectorInfo {
  name: string;
  pChange: number;
  /** sector% − nifty% */
  relVsNifty: number;
  /** % of the sector's F&O constituents moving with the sector sign. */
  breadthPct: number | null;
  constituents: number;
}

export interface PickContext {
  niftyPChange: number | null;
  bankNiftyPChange: number | null;
  vix: number | null;
  vixPChange: number | null;
  /** All sector indices from the heatmap (for the context strip). */
  sectors: SectorInfo[];
  /** symbol → sector names it belongs to (usually 1). */
  symbolSectors: Map<string, string[]>;
  banSet: Set<string>;
  banAvailable: boolean;
  resultsSet: Set<string>;
  resultsAvailable: boolean;
  baselines: Map<string, BaselineStats>;
  /** Previous 5-min slot (same trading day) and the one before it. */
  prevSlot: Map<string, { openInterest: number; volume: number }>;
  prevPrevSlot: Map<string, { openInterest: number; volume: number }>;
  /** Per-underlying CE/PE aggregates (partial: most-active contracts feed). */
  optionsFlow: Map<string, { callVolume: number; putVolume: number; callPremTurnover: number; putPremTurnover: number }>;
  prevOptionsFlow: Map<string, { callPremTurnover: number; putPremTurnover: number }>;
  chains: Map<string, ChainSummary>;
  /** Today's realized range % per symbol (from stored intraday snapshots). */
  todayRangePct: Map<string, number>;
}

export interface RejectedRow {
  symbol: string;
  reasons: string[];
}

export interface PickCandidate {
  row: UniverseRow;
  direction: Direction;
  quadrant: Quadrant;
  sector: SectorInfo | null;
  expiryWarning: boolean;
  chain: ChainSummary | null;
}

export interface ScoredPick extends PickCandidate {
  rank: number;
  score: number; // 0–100
  confidence: "high" | "medium" | "low";
  components: Partial<Record<SignalKey, number>>; // percentile per signal
  componentsAvailable: number;
  reason: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function classifyQuadrant(pChange: number, changeInOI: number | null): Quadrant | null {
  if (changeInOI === null || changeInOI === 0 || pChange === 0) return null;
  if (pChange > 0 && changeInOI > 0) return "long-buildup";
  if (pChange > 0 && changeInOI < 0) return "short-covering";
  if (pChange < 0 && changeInOI > 0) return "short-buildup";
  return "long-unwinding";
}

function primarySector(row: UniverseRow, ctx: PickContext): SectorInfo | null {
  const names = ctx.symbolSectors.get(row.symbol) ?? [];
  for (const name of names) {
    const s = ctx.sectors.find((x) => x.name === name);
    if (s) return s;
  }
  return null;
}

/**
 * Stage-1 gates (no option-chain data yet): universe hygiene, absolute
 * floors, ban/results/expiry, quadrant, sector alignment.
 */
export function applyStage1Gates(
  rows: UniverseRow[],
  ctx: PickContext,
): { candidates: PickCandidate[]; rejected: RejectedRow[] } {
  const cfg = GATE_CONFIG;
  const candidates: PickCandidate[] = [];
  const rejected: RejectedRow[] = [];

  for (const row of rows) {
    const reasons: string[] = [];

    if (cfg.rejectBanned && ctx.banAvailable && ctx.banSet.has(row.symbol)) {
      reasons.push("F&O ban (95% MW limit)");
    }
    if (cfg.rejectResultsToday && ctx.resultsAvailable && ctx.resultsSet.has(row.symbol)) {
      reasons.push("results scheduled today");
    }
    if (row.daysToNearestExpiry !== null && row.daysToNearestExpiry < cfg.minDaysToExpiryHard) {
      reasons.push(`nearest expiry in ${row.daysToNearestExpiry}d (expiry distortion)`);
    }
    if (row.openInterest < cfg.minFuturesOI) {
      reasons.push(`futures OI ${Math.round(row.openInterest).toLocaleString("en-IN")} below floor`);
    }
    const absOiChg = row.changeInOI === null ? null : Math.abs(row.changeInOI);
    if (absOiChg !== null && absOiChg < cfg.minAbsChangeInOI) {
      reasons.push(`|ΔOI| ${Math.round(absOiChg).toLocaleString("en-IN")} — tiny base`);
    }
    if (row.volume < cfg.minFuturesVolume) {
      reasons.push("futures volume below floor");
    }
    if (row.turnover < cfg.minTurnoverInr) {
      reasons.push("futures turnover below floor");
    }

    const quadrant = classifyQuadrant(row.pChange, row.changeInOI);
    let direction: Direction | null = null;
    if (quadrant === "long-buildup") direction = "CE";
    else if (quadrant === "short-buildup") direction = "PE";
    else if (quadrant === "short-covering") reasons.push("short covering — weak quadrant for buying");
    else if (quadrant === "long-unwinding") reasons.push("long unwinding — weak quadrant for buying");
    else reasons.push("no usable OI/price quadrant");

    const sector = primarySector(row, ctx);
    if (direction && sector) {
      const signedRel = direction === "CE" ? sector.relVsNifty : -sector.relVsNifty;
      const signedBreadth = sector.breadthPct;
      const opposing = signedRel < cfg.sectorGateRelTolerancePct;
      const poorBreadth = signedBreadth !== null && signedBreadth < cfg.minSectorBreadthPct && signedRel < 0;
      if (opposing || poorBreadth) {
        reasons.push(
          `${sector.name} opposing ${direction} (rel ${sector.relVsNifty >= 0 ? "+" : ""}${sector.relVsNifty.toFixed(2)}% vs Nifty)`,
        );
      }
    }

    if (reasons.length > 0) {
      rejected.push({ symbol: row.symbol, reasons });
      continue;
    }

    candidates.push({
      row,
      direction: direction!,
      quadrant: quadrant!,
      sector,
      expiryWarning:
        row.daysToNearestExpiry !== null && row.daysToNearestExpiry <= cfg.expirySoftDays,
      chain: null,
    });
  }

  return { candidates, rejected };
}

/**
 * Stage-2 gates (option-chain liquidity). Symbols whose chain feed was
 * unavailable are NOT rejected — they pass with `chain: null` and the
 * downstream components that need a chain become unavailable instead of
 * being faked.
 */
export function applyStage2Gates(
  candidates: PickCandidate[],
  chains: Map<string, ChainSummary>,
): { candidates: PickCandidate[]; rejected: RejectedRow[] } {
  const cfg = GATE_CONFIG;
  const kept: PickCandidate[] = [];
  const rejected: RejectedRow[] = [];

  for (const c of candidates) {
    const chain = chains.get(c.row.symbol) ?? null;
    const reasons: string[] = [];
    if (chain?.available) {
      if (chain.spreadPct !== null && chain.spreadPct > cfg.maxAtmSpreadPct) {
        reasons.push(`ATM spread ${chain.spreadPct.toFixed(1)}% too wide`);
      }
      const sideVol = c.direction === "CE" ? chain.atmCeVolume : chain.atmPeVolume;
      if (sideVol !== null && sideVol < cfg.minAtmSideVolume) {
        reasons.push(`ATM±2 ${c.direction} volume ${Math.round(sideVol)} too thin`);
      }
    }
    if (reasons.length > 0) {
      rejected.push({ symbol: c.row.symbol, reasons });
    } else {
      kept.push({ ...c, chain });
    }
  }
  return { candidates: kept, rejected };
}

function winsorize(values: (number | null)[], lo = 1, hi = 99): (number | null)[] {
  const sorted = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (sorted.length < 4) return values;
  const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)))];
  const loV = pick(lo);
  const hiV = pick(hi);
  return values.map((v) => (v === null ? null : Math.min(hiV, Math.max(loV, v))));
}

/** Percentile ranks (0–100) aligned with input order; nulls stay null. */
function percentileRanks(values: (number | null)[]): (number | null)[] {
  const indexed = values
    .map((v, i) => ({ v, i }))
    .filter((x): x is { v: number; i: number } => x.v !== null);
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (indexed.length === 0) return out;
  if (indexed.length === 1) {
    out[indexed[0].i] = 50;
    return out;
  }
  indexed.sort((a, b) => a.v - b.v);
  indexed.forEach((x, rank) => {
    out[x.i] = Math.round((rank / (indexed.length - 1)) * 100);
  });
  return out;
}

interface RawComponents {
  relVolumeZ: number | null;
  betaAdjustedRS: number | null;
  oiAcceleration: number | null;
  oiBuildupStrength: number | null;
  optionFlow: number | null;
  wallHeadroom: number | null;
  edgeRatio: number | null;
  ivCheapness: number | null;
  sectorAlignment: number | null;
}

function rawComponents(c: PickCandidate, ctx: PickContext, ivPool: (number | null)[]): RawComponents {
  const { row, direction } = c;
  const sign = direction === "CE" ? 1 : -1;
  const base = ctx.baselines.get(row.symbol);
  const chain = c.chain;

  // Time-of-day relative volume z-score vs same-slot 20-day baseline.
  let relVolumeZ: number | null = null;
  if (base?.slotVolumeMedian !== null && base?.slotVolumeMedian !== undefined && base.slotVolumeStd && base.slotVolumeStd > 0) {
    relVolumeZ = (row.volume - base.slotVolumeMedian) / base.slotVolumeStd;
  }

  // Beta-adjusted relative strength vs Nifty (beta=1 fallback, flagged by
  // the server layer when estimated from insufficient data).
  const beta = base?.beta ?? 1;
  const betaAdjustedRS =
    ctx.niftyPChange === null ? null : sign * (row.pChange - beta * ctx.niftyPChange);

  // OI acceleration: Δaccel between the last two 5-min snapshot intervals,
  // as % of current OI (scale-free; percentile-normalized later anyway).
  let oiAcceleration: number | null = null;
  const p1 = ctx.prevSlot.get(row.symbol);
  const p2 = ctx.prevPrevSlot.get(row.symbol);
  if (p1 && p2 && row.openInterest > 0) {
    const dNow = row.openInterest - p1.openInterest;
    const dPrev = p1.openInterest - p2.openInterest;
    oiAcceleration = ((dNow - dPrev) / row.openInterest) * 100;
  }

  // Buildup strength: |OI % change vs prev day| (tiny-base gated already).
  const oiBuildupStrength = row.oiChangePct === null ? null : Math.abs(row.oiChangePct);

  // Option flow: premium-turnover share on the trade side (+ its intraday
  // delta when the previous snapshot exists). Partial feed — see server.ts.
  let optionFlow: number | null = null;
  const flow = ctx.optionsFlow.get(row.symbol);
  if (flow) {
    const totalPrem = flow.callPremTurnover + flow.putPremTurnover;
    if (totalPrem > 0) {
      const share = direction === "CE"
        ? flow.callPremTurnover / totalPrem
        : flow.putPremTurnover / totalPrem;
      let delta = 0;
      const prev = ctx.prevOptionsFlow.get(row.symbol);
      if (prev) {
        const prevTotal = prev.callPremTurnover + prev.putPremTurnover;
        if (prevTotal > 0) {
          const prevShare = direction === "CE"
            ? prev.callPremTurnover / prevTotal
            : prev.putPremTurnover / prevTotal;
          delta = share - prevShare;
        }
      }
      optionFlow = share * 100 + delta * 100;
    }
  }

  // Wall headroom in units of average daily range.
  let wallHeadroom: number | null = null;
  const adrPct = base?.avgDailyRangePct ?? ctx.todayRangePct.get(row.symbol) ?? null;
  const spot = row.underlyingValue || row.lastPrice;
  if (chain?.available && adrPct && adrPct > 0 && spot > 0) {
    if (direction === "CE" && chain.ceWallStrike !== null) {
      wallHeadroom = ((chain.ceWallStrike - spot) / spot / (adrPct / 100));
    } else if (direction === "PE" && chain.peWallStrike !== null) {
      wallHeadroom = ((spot - chain.peWallStrike) / spot / (adrPct / 100));
    }
  }

  // Edge: realized range today vs straddle-implied move.
  let edgeRatio: number | null = null;
  const todayRange = ctx.todayRangePct.get(row.symbol) ?? null;
  if (chain?.available && chain.straddlePct && chain.straddlePct > 0 && todayRange !== null) {
    edgeRatio = todayRange / chain.straddlePct;
  }

  // IV cheapness needs the cross-sectional pool (computed by caller).
  void ivPool;
  let ivCheapness: number | null = null;
  const iv = direction === "CE" ? chain?.ceIV : chain?.peIV;
  if (chain?.available && iv !== null && iv !== undefined) {
    const below = ivPool.filter((v) => v !== null && v < iv).length;
    const total = ivPool.filter((v) => v !== null).length;
    if (total >= 3) ivCheapness = 100 - (below / total) * 100;
  }

  // Sector alignment: signed sector-vs-Nifty + breadth + leader-vs-sector.
  let sectorAlignment: number | null = null;
  if (c.sector) {
    const breadth = c.sector.breadthPct ?? 50;
    const leader = sign * (row.pChange - c.sector.pChange);
    sectorAlignment = sign * c.sector.relVsNifty * 10 + breadth + leader * 5;
  } else if (ctx.niftyPChange !== null) {
    sectorAlignment = 50 + sign * (row.pChange - ctx.niftyPChange) * 5;
  }

  return {
    relVolumeZ,
    betaAdjustedRS,
    oiAcceleration,
    oiBuildupStrength,
    optionFlow,
    wallHeadroom,
    edgeRatio,
    ivCheapness,
    sectorAlignment,
  };
}

const COMPONENT_LABELS: Record<SignalKey, string> = {
  relVolumeZ: "relative volume",
  betaAdjustedRS: "strength vs Nifty",
  oiAcceleration: "OI acceleration",
  oiBuildupStrength: "OI buildup",
  optionFlow: "option flow",
  wallHeadroom: "wall headroom",
  edgeRatio: "edge vs implied",
  ivCheapness: "cheap IV",
  sectorAlignment: "sector alignment",
};

export function scoreCandidates(
  candidates: PickCandidate[],
  ctx: PickContext,
): { CE: ScoredPick[]; PE: ScoredPick[] } {
  const out: Record<Direction, ScoredPick[]> = { CE: [], PE: [] };

  for (const direction of ["CE", "PE"] as Direction[]) {
    const pool = candidates.filter((c) => c.direction === direction);
    if (pool.length === 0) continue;

    const ivPool = pool.map((c) => {
      const iv = direction === "CE" ? c.chain?.ceIV : c.chain?.peIV;
      return c.chain?.available ? (iv ?? null) : null;
    });
    const raws = pool.map((c) => rawComponents(c, ctx, ivPool));

    const keys = Object.keys(SIGNAL_WEIGHTS) as SignalKey[];
    const pctByKey = {} as Record<SignalKey, (number | null)[]>;
    for (const key of keys) {
      pctByKey[key] = percentileRanks(winsorize(raws.map((r) => r[key])));
    }

    const scored = pool.map((c, i) => {
      const components: Partial<Record<SignalKey, number>> = {};
      let weighted = 0;
      let weightSum = 0;
      let available = 0;
      const contributions: { key: SignalKey; pct: number; points: number }[] = [];
      for (const key of keys) {
        const pct = pctByKey[key][i];
        if (pct === null) continue;
        components[key] = pct;
        const w = SIGNAL_WEIGHTS[key];
        weighted += w * pct;
        weightSum += w;
        available += 1;
        contributions.push({ key, pct, points: w * pct });
      }
      const score = weightSum > 0 ? round2(weighted / weightSum) : 0;
      const confidence: ScoredPick["confidence"] =
        score >= 65 && available >= 5 ? "high" : score >= 45 && available >= 3 ? "medium" : "low";

      contributions.sort((a, b) => b.points - a.points);
      const top = contributions.slice(0, 2).map((x) => COMPONENT_LABELS[x.key]);
      const sectorName = c.sector?.name ?? "no sector";
      const reason = `${c.quadrant.replace("-", " ")} · ${sectorName} · led by ${top.join(" + ") || "—"}`;

      return { ...c, rank: 0, score, confidence, components, componentsAvailable: available, reason };
    });

    scored.sort((a, b) => b.score - a.score);
    out[direction] = scored;
  }

  return out;
}

/** JSON payload served by /api/picks and consumed by the UI. */
export interface PicksPayload {
  asOf: string; // ISO timestamp of the freshest upstream fetch
  slot: string; // "HH:MM" IST slot these picks were computed for
  provisional: boolean; // true before 09:20 IST
  stale: boolean;
  context: {
    nifty: { value: number; pChange: number } | null;
    bankNifty: { value: number; pChange: number } | null;
    vix: { value: number; pChange: number } | null;
    /** One-line market bias derived from sector breadth/rel-strength. */
    bias: string;
    sectors: SectorInfo[];
  };
  picks: { CE: ScoredPick[]; PE: ScoredPick[] };
  /** Next survivors per direction, logged as the Phase-6 benchmark ("rest"). */
  benchmark: ScoredPick[];
  restCount: number;
  rejected: RejectedRow[];
  meta: {
    universe: number;
    stage1Survivors: number;
    chainsAvailable: number;
    chainsAttempted: number;
    banAvailable: boolean;
    banSource: string;
    resultsAvailable: boolean;
    dbAvailable: boolean;
    baselineDays: number;
    baselineNote: string;
  };
}

/** Rank with the max-one-pick-per-sector rule. */
export function applyRankConfig(
  scored: Record<Direction, ScoredPick[]>,
): { CE: ScoredPick[]; PE: ScoredPick[]; rest: ScoredPick[] } {
  const result: Record<Direction, ScoredPick[]> = { CE: [], PE: [] };
  const rest: ScoredPick[] = [];

  for (const direction of ["CE", "PE"] as Direction[]) {
    const usedSectors = new Set<string>();
    let rank = 0;
    for (const pick of scored[direction]) {
      const sectorKey = pick.sector?.name ?? `__${pick.row.symbol}`;
      if (result[direction].length < RANK_CONFIG.picksPerDirection && !usedSectors.has(sectorKey)) {
        rank += 1;
        result[direction].push({ ...pick, rank });
        usedSectors.add(sectorKey);
      } else {
        rest.push({ ...pick, rank: 0 });
      }
    }
  }
  return { CE: result.CE, PE: result.PE, rest };
}
