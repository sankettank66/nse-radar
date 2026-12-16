/**
 * Phase 2 gates + Phase 5 weights — the single tuning surface for the
 * 9:20 option-buying picks. Everything quantitative lives here; the engine
 * (lib/picks/engine.ts) only consumes these values.
 *
 * Units are whatever NSE's snapshot feeds return:
 *   - futures volume / openInterest: contracts (summed across expiries)
 *   - changeInOI: contracts vs previous trading day (OI-spurts feed)
 *   - turnover: INR
 * Defaults are deliberately conservative starting points — tune from the
 * Phase 6 results page, not from vibes.
 */

export const GATE_CONFIG = {
  /** Hard reject: banned (when the ban list could be fetched). */
  rejectBanned: true,
  /** Hard reject: scheduled results today (when that feed is available). */
  rejectResultsToday: true,
  /** Hard reject if nearest futures expiry is sooner than this many days. */
  minDaysToExpiryHard: 3,
  /** Warning flag (not a reject) inside this many days to expiry. */
  expirySoftDays: 7,
  /** Absolute floors — kill tiny-base spikes. */
  minFuturesOI: 200_000,
  minAbsChangeInOI: 20_000,
  minFuturesVolume: 20_000,
  minTurnoverInr: 20_000_000, // ₹2 Cr
  /** ATM option liquidity (only when a usable option chain was returned). */
  maxAtmSpreadPct: 10, // (ask-bid)/mid, % — when bid/ask fields exist
  minAtmSideVolume: 500, // contracts, ATM±2 strikes on the trade side
  /** Sector gate: sectorRel = sector% − nifty%. Reject below tolerance. */
  sectorGateRelTolerancePct: -0.15,
  /** …or when breadth is poor AND the sector is opposing. */
  minSectorBreadthPct: 35,
} as const;

/** Component weights for the weighted percentile score. Sum = 1. */
export const SIGNAL_WEIGHTS = {
  relVolumeZ: 0.18,
  betaAdjustedRS: 0.16,
  oiAcceleration: 0.14,
  oiBuildupStrength: 0.1,
  optionFlow: 0.12,
  wallHeadroom: 0.1,
  edgeRatio: 0.08,
  ivCheapness: 0.06,
  sectorAlignment: 0.06,
} as const;

export type SignalKey = keyof typeof SIGNAL_WEIGHTS;

export const RANK_CONFIG = {
  picksPerDirection: 3,
  maxPerSector: 1,
  /** Cap option-chain fetches per picks computation (latency control). */
  maxChainFetches: 24,
  chainConcurrency: 4,
} as const;

/** Picks are provisional before this IST minute-of-day (09:20). */
export const PICKS_DECISION_MINUTES_IST = 9 * 60 + 20;
/** 9:15–9:20 IST highlight window, inclusive start. */
export const PICK_WINDOW = { start: 9 * 60 + 15, end: 9 * 60 + 20 } as const;

/** Phase 6 follow-up slots (IST "HH:MM") and their log keys. */
export const FOLLOWUP_SLOTS = [
  { slot: "10:00", key: "t1000" },
  { slot: "10:30", key: "t1030" },
  { slot: "11:30", key: "t1130" },
] as const;
export type FollowupKey = (typeof FOLLOWUP_SLOTS)[number]["key"];
