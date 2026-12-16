import mongoose from "mongoose";
import type { FollowupKey } from "@/lib/config/picks";

/**
 * Phase 6 validation log: the 09:20 picks (Top-3 per direction plus the
 * next survivors as the "rest" benchmark), with spot/premium follow-ups
 * captured at 10:00 / 10:30 / 11:30 IST by the snapshot collector.
 * Premium follow-ups are null when the option chain was unavailable at
 * capture time — spot follow-ups are then recovered from stored snapshots
 * by the results API.
 */

const FollowupSchema = new mongoose.Schema(
  {
    spot: { type: Number, default: null },
    premium: { type: Number, default: null },
    strike: { type: Number, default: null },
    ts: { type: Date, default: null },
  },
  { _id: false },
);

export interface FollowupDoc {
  spot: number | null;
  premium: number | null;
  strike: number | null;
  ts: Date | null;
}

const PickLogSchema = new mongoose.Schema(
  {
    date: { type: String, required: true }, // YYYYMMDD IST
    timeSlot: { type: String, required: true, default: "09:20" },
    direction: { type: String, enum: ["CE", "PE"], required: true },
    symbol: { type: String, required: true },
    sector: { type: String, default: null },
    /** 1..3 for Top-3 picks, 0 for the "rest" benchmark rows. */
    rank: { type: Number, required: true },
    score: Number,
    quadrant: String,
    spotAtPick: Number,
    atmStrikeAtPick: { type: Number, default: null },
    atmPremiumAtPick: { type: Number, default: null },
    followups: {
      t1000: { type: FollowupSchema, default: () => ({}) },
      t1030: { type: FollowupSchema, default: () => ({}) },
      t1130: { type: FollowupSchema, default: () => ({}) },
    },
    expireAt: { type: Date, required: true },
  },
  { timestamps: true },
);

PickLogSchema.index({ date: 1, direction: 1, rank: 1 });
PickLogSchema.index({ date: 1, timeSlot: 1, direction: 1, symbol: 1 }, { unique: true });
PickLogSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

export const PICK_LOG_RETENTION_DAYS = 370;

export type PickFollowups = Record<FollowupKey, FollowupDoc>;

export const PickLog =
  mongoose.models.PickLog || mongoose.model("PickLog", PickLogSchema);
