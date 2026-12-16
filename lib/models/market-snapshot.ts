import mongoose from "mongoose";

/**
 * Raw, timestamped intraday market snapshot — the Phase 1 data layer.
 *
 * One document per 5-minute slot (09:15, 09:20, ... IST), holding the raw
 * per-symbol inputs the later phases need for baselines:
 *   - futures price / volume / turnover / OI per F&O stock
 *   - OI-spurt deltas (changeInOI vs prev trading day)
 *   - per-underlying CE/PE aggregates (volume + premium turnover)
 *   - sector indices + headline indices (NIFTY, BANKNIFTY, INDIA VIX)
 *
 * Deliberately NOT stored here: per-strike option chains (huge, and only
 * needed for the ~dozen gate survivors — fetched on demand in Phase 3).
 * ATM premium/IV therefore start as `null` placeholders in later phases.
 *
 * Retention: `expireAt` = timestamp + 25 days with a TTL index, so the
 * rolling 20-trading-day baseline window is always available and older
 * snapshots drop off automatically. One doc ≈ 200 symbols × ~120 bytes
 * plus spurts ≈ 30–60 KB; ~75 slots/day ≈ 2–5 MB/day, ~100 MB / 20 days.
 */

const FuturesEntrySchema = new mongoose.Schema(
  {
    symbol: String,
    lastPrice: Number,
    pChange: Number,
    volume: Number,
    turnover: Number,
    openInterest: Number,
    underlyingValue: Number,
  },
  { _id: false },
);

const OiSpurtSchema = new mongoose.Schema(
  {
    symbol: String,
    latestOI: Number,
    prevOI: Number,
    changeInOI: Number,
    avgInOI: Number,
    volume: Number,
    underlyingValue: Number,
  },
  { _id: false },
);

const OptionsActivitySchema = new mongoose.Schema(
  {
    symbol: String,
    callVolume: Number,
    putVolume: Number,
    callPremTurnover: Number,
    putPremTurnover: Number,
  },
  { _id: false },
);

const IndexSnapshotSchema = new mongoose.Schema(
  {
    /** NSE index name as returned by heatmap-index, e.g. "NIFTY 50", "INDIA VIX". */
    index: String,
    current: Number,
    pChange: Number,
    open: Number,
    high: Number,
    low: Number,
  },
  { _id: false },
);

const MarketSnapshotSchema = new mongoose.Schema(
  {
    /** Slot start (floored to 5 min), UTC Date. */
    timestamp: { type: Date, required: true },
    /** IST calendar day, "YYYYMMDD". */
    date: { type: String, required: true },
    /** "HH:MM" IST slot label. */
    timeSlot: { type: String, required: true },
    /** When each upstream dataset was actually fetched from NSE (epoch ms). */
    fetchedAt: {
      futures: Number,
      oiSpurts: Number,
      mostActive: Number,
      sectors: Number,
      optionsActivity: Number,
    },
    indices: [IndexSnapshotSchema],
    sectors: [IndexSnapshotSchema],
    futures: [FuturesEntrySchema],
    oiSpurts: [OiSpurtSchema],
    optionsActivity: [OptionsActivitySchema],
    counts: { futures: Number, oiSpurts: Number, optionsActivity: Number },
    /** timestamp + RETENTION_DAYS, for the TTL index below. */
    expireAt: { type: Date, required: true },
  },
  { timestamps: true },
);

MarketSnapshotSchema.index({ date: 1, timeSlot: 1 }, { unique: true });
MarketSnapshotSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

export const RETENTION_DAYS = 25;

export const MarketSnapshot =
  mongoose.models.MarketSnapshot ||
  mongoose.model("MarketSnapshot", MarketSnapshotSchema);
