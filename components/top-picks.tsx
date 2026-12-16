"use client";

import { useState, useEffect, useCallback } from "react";
import { cn, formatPercent, formatPrice, isMarketOpen } from "@/lib/utils";
import { formatISTTime, istMinutesOfDay } from "@/lib/ist";
import { PICK_WINDOW } from "@/lib/config/picks";
import type { PicksPayload, ScoredPick } from "@/lib/picks/engine";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

const COMPONENT_CHIP_LABELS: Record<string, string> = {
  relVolumeZ: "RelVol",
  betaAdjustedRS: "vs Nifty",
  oiAcceleration: "OI accel",
  oiBuildupStrength: "Buildup",
  optionFlow: "Opt flow",
  wallHeadroom: "Wall",
  edgeRatio: "Edge",
  ivCheapness: "Cheap IV",
  sectorAlignment: "Sector",
};

function useNowTick(intervalMs = 30_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function TopPicks() {
  const [data, setData] = useState<PicksPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [showRejected, setShowRejected] = useState(false);
  const now = useNowTick();
  const minutesIST = istMinutesOfDay(now);
  const inDecisionWindow = minutesIST >= PICK_WINDOW.start && minutesIST <= PICK_WINDOW.end;

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/picks", { cache: "no-store" });
      const json = (await res.json()) as PicksPayload & { error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load picks");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    if (!isMarketOpen()) return;
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [load]);

  // Fallback snapshot scheduler: while this tab is open during market hours,
  // ping the collector every 5 minutes. Server-side slot dedupe makes extra
  // pings (or overlap with the external cron) harmless no-ops.
  useEffect(() => {
    if (!isMarketOpen()) return;
    const pingCapture = () => {
      fetch("/api/scanner/capture", { method: "POST", keepalive: true }).catch(() => {
        // non-critical — external cron is the primary scheduler
      });
    };
    pingCapture();
    const id = setInterval(pingCapture, 5 * 60_000);
    return () => clearInterval(id);
  }, []);

  if (loading) {
    return (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Skeleton className="h-64 rounded-xl" />
        <Skeleton className="h-64 rounded-xl" />
      </div>
    );
  }

  if (!data) {
    return (
      <Card className="rounded-xl border border-border shadow-none">
        <CardContent className="px-6 py-8 text-center text-sm text-muted-foreground">
          Picks unavailable{error ? ` — ${error}` : ""}. NSE data may be blocked or stale; check back after the open.
        </CardContent>
      </Card>
    );
  }

  const { context, picks, rejected, meta } = data;
  const idxLabel = (idx: { value: number; pChange: number } | null, name: string) =>
    idx ? (
      <span key={name} className="inline-flex items-baseline gap-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{name}</span>
        <span className="font-mono text-sm tabular-nums">{formatPrice(idx.value)}</span>
        <span className={cn("font-mono text-[12px] tabular-nums", idx.pChange >= 0 ? "text-semantic-up" : "text-semantic-down")}>
          {formatPercent(idx.pChange)}
        </span>
      </span>
    ) : (
      <span key={name} className="inline-flex items-baseline gap-1.5 text-muted-foreground">
        <span className="text-[11px] font-semibold uppercase tracking-wider">{name}</span>—
      </span>
    );

  return (
    <div className={cn("flex flex-col gap-4 rounded-xl", inDecisionWindow && "ring-2 ring-amber-500/60 ring-offset-2 ring-offset-background p-2 -m-2")}>
      {/* Market context strip */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-border bg-muted/30 px-5 py-3">
        {idxLabel(context.nifty, "Nifty 50")}
        {idxLabel(context.bankNifty, "Bank Nifty")}
        {idxLabel(context.vix, "India VIX")}
        <span className="text-sm text-muted-foreground">
          Bias: <span className="font-medium text-foreground">{context.bias}</span>
        </span>
        <span className="ml-auto text-[12px] text-muted-foreground tabular-nums">
          as of {formatISTTime(new Date(data.asOf))} IST · slot {data.slot}
          {data.stale && (
            <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wider bg-amber-500/15 text-amber-500">
              stale
            </span>
          )}
        </span>
      </div>

      {inDecisionWindow && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-5 py-3 text-sm">
          <span className="font-semibold">9:15–9:20 decision window.</span>{" "}
          <span className="text-muted-foreground">
            Picks below are computed for this slot{data.provisional ? " and freeze at 9:20" : ""}. Data before 9:20 is provisional by construction.
          </span>
        </div>
      )}
      {data.provisional && !inDecisionWindow && (
        <p className="text-[13px] text-muted-foreground px-1">
          Provisional — before 09:20 IST. Relative-volume baselines compare against the same slot on prior days.
        </p>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <PickColumn title="Top 3 CE — option buying" picks={picks.CE} direction="CE" />
        <PickColumn title="Top 3 PE — option buying" picks={picks.PE} direction="PE" />
      </div>

      <p className="text-[12px] text-muted-foreground px-1">
        Universe {meta.universe} F&amp;O stocks · {meta.stage1Survivors} passed hard gates · option chains available for{" "}
        {meta.chainsAvailable}/{meta.chainsAttempted} screened names
        {!meta.banAvailable && " · ban-list unavailable (gate skipped)"}
        {!meta.resultsAvailable && " · results calendar unavailable (gate skipped)"}
        {!meta.dbAvailable && " · snapshot history unavailable (baselines empty)"}
        {meta.dbAvailable && ` · ${meta.baselineNote}`}
      </p>

      {/* Rejected because… */}
      <Card className="rounded-xl border border-border shadow-none">
        <CardHeader className="px-6 pt-5 pb-3">
          <button
            onClick={() => setShowRejected((v) => !v)}
            className="flex w-full items-center justify-between cursor-pointer text-left"
          >
            <CardTitle className="text-[15px] font-semibold tracking-tight">
              Rejected because… <span className="text-muted-foreground font-normal text-sm ml-1">{rejected.length} symbols</span>
            </CardTitle>
            <span className="text-muted-foreground text-sm">{showRejected ? "hide" : "show"}</span>
          </button>
        </CardHeader>
        {showRejected && (
          <CardContent className="px-6 pb-5">
            <div className="flex flex-col gap-1.5 max-h-80 overflow-y-auto pr-1">
              {rejected.slice(0, 120).map((r) => (
                <div key={r.symbol} className="text-[13px] flex gap-2">
                  <span className="font-medium w-28 shrink-0">{r.symbol}</span>
                  <span className="text-muted-foreground">{r.reasons.join(" · ")}</span>
                </div>
              ))}
              {rejected.length > 120 && (
                <p className="text-[12px] text-muted-foreground mt-1">…and {rejected.length - 120} more (mostly below liquidity floors).</p>
              )}
            </div>
          </CardContent>
        )}
      </Card>
    </div>
  );
}

function PickColumn({ title, picks, direction }: { title: string; picks: ScoredPick[]; direction: "CE" | "PE" }) {
  const accent = direction === "CE" ? "text-semantic-up" : "text-semantic-down";
  return (
    <Card className="rounded-xl border border-border shadow-none">
      <CardHeader className="px-6 pt-6 pb-4">
        <CardTitle className="text-[18px] font-semibold tracking-tight">
          <span className={accent}>{direction}</span>
          <span className="ml-2">{title.replace(/^(Top 3 (CE|PE) — )/, "")}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-6 pb-5">
        {picks.length === 0 ? (
          <p className="text-sm text-muted-foreground py-6 text-center">
            No {direction} pick cleared every gate this slot. An empty list is a valid answer.
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {picks.map((p) => (
              <div key={p.row.symbol} className="rounded-xl border border-border px-4 py-3.5">
                <div className="flex items-baseline justify-between gap-3">
                  <div className="flex items-baseline gap-2 min-w-0">
                    <span className="text-[11px] font-semibold text-muted-foreground">#{p.rank}</span>
                    <span className="font-semibold text-[17px] tracking-tight truncate">{p.row.symbol}</span>
                    <span className={cn("font-mono text-[13px] tabular-nums", p.row.pChange >= 0 ? "text-semantic-up" : "text-semantic-down")}>
                      {formatPercent(p.row.pChange)}
                    </span>
                  </div>
                  <span
                    className={cn(
                      "px-2 py-0.5 rounded text-[12px] font-mono font-semibold tabular-nums shrink-0",
                      p.score >= 65 ? "bg-semantic-up/15 text-semantic-up" : p.score >= 45 ? "bg-muted text-foreground" : "bg-muted text-muted-foreground",
                    )}
                  >
                    {p.score.toFixed(0)}
                  </span>
                </div>
                <p className="text-[13px] text-muted-foreground mt-1 leading-snug">{p.reason}</p>
                <p className="text-[12px] text-muted-foreground mt-1 tabular-nums">
                  Spot {formatPrice(p.row.underlyingValue || p.row.lastPrice)}
                  {p.chain?.available && p.chain.atmStrike !== null && (
                    <>
                      {" · "}ATM {direction} {p.chain.atmStrike} @{" "}
                      {formatPrice((direction === "CE" ? p.chain.cePremium : p.chain.pePremium) ?? 0)}
                    </>
                  )}
                  {p.sector && <> · {p.sector.name} rel {p.sector.relVsNifty >= 0 ? "+" : ""}{p.sector.relVsNifty.toFixed(2)}%</>}
                  {p.expiryWarning && <span className="text-amber-500"> · expiry ≤7d</span>}
                </p>
                <div className="flex flex-wrap gap-1.5 mt-2.5">
                  {Object.entries(p.components)
                    .filter(([, v]) => v !== undefined)
                    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
                    .slice(0, 4)
                    .map(([k, v]) => (
                      <span key={k} className="px-1.5 py-0.5 rounded bg-muted text-[11px] font-mono tabular-nums text-muted-foreground">
                        {COMPONENT_CHIP_LABELS[k] ?? k} {v}
                      </span>
                    ))}
                  {p.componentsAvailable < 5 && (
                    <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-500 text-[11px] font-medium">
                      low data ({p.componentsAvailable} signals)
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
