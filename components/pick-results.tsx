"use client";

import { useState, useEffect } from "react";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

interface StatBlock {
  picks: number;
  evaluated: number;
  hitRatePct: number | null;
  avgSpotReturnPct: number | null;
  avgPremiumReturnPct: number | null;
}
interface EntryResult {
  date: string;
  direction: "CE" | "PE";
  symbol: string;
  sector: string | null;
  rank: number;
  score: number | null;
  spotReturnPct: number | null;
  premiumReturnPct: number | null;
  followupSlot: string | null;
}
interface DayResult {
  date: string;
  CE: StatBlock;
  PE: StatBlock;
  rest: StatBlock;
  entries: EntryResult[];
}
interface ResultsResponse {
  days: DayResult[];
  summary: { CE: StatBlock; PE: StatBlock; rest: StatBlock } | null;
  totalLogged?: number;
  note?: string;
  error?: string;
}

function fmtPct(v: number | null): string {
  if (v === null) return "—";
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
}
function pctClass(v: number | null): string {
  if (v === null) return "text-muted-foreground";
  return v >= 0 ? "text-semantic-up" : "text-semantic-down";
}

function StatLine({ label, stat }: { label: string; stat: StatBlock }) {
  return (
    <div className="text-[13px]">
      <span className="font-semibold">{label}</span>
      <span className="text-muted-foreground">
        {" "}· {stat.evaluated}/{stat.picks} evaluated · hit{" "}
        {stat.hitRatePct === null ? "—" : `${stat.hitRatePct.toFixed(1)}%`} · avg spot{" "}
      </span>
      <span className={cn("font-mono tabular-nums", pctClass(stat.avgSpotReturnPct))}>{fmtPct(stat.avgSpotReturnPct)}</span>
      <span className="text-muted-foreground"> · avg premium </span>
      <span className={cn("font-mono tabular-nums", pctClass(stat.avgPremiumReturnPct))}>{fmtPct(stat.avgPremiumReturnPct)}</span>
    </div>
  );
}

export function PickResults() {
  const [data, setData] = useState<ResultsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/picks/results", { cache: "no-store" })
      .then(async (r) => {
        const j = (await r.json()) as ResultsResponse;
        if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
        setData(j);
      })
      .catch((e) => setError(e instanceof Error ? e.message : "Failed to load results"))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <Skeleton className="h-64 rounded-xl" />;
  if (error) {
    return (
      <Card className="rounded-xl border border-border shadow-none">
        <CardContent className="px-6 py-8 text-sm text-muted-foreground text-center">Results unavailable — {error}</CardContent>
      </Card>
    );
  }
  if (!data || data.days.length === 0) {
    return (
      <Card className="rounded-xl border border-border shadow-none">
        <CardContent className="px-6 py-8 text-sm text-muted-foreground text-center">
          {data?.note ?? "No logged picks yet."}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {data.summary && (
        <Card className="rounded-xl border border-border shadow-none">
          <CardHeader className="px-6 pt-6 pb-3">
            <CardTitle className="text-[18px] font-semibold tracking-tight">Top-3 vs the rest — all logged days</CardTitle>
          </CardHeader>
          <CardContent className="px-6 pb-5 flex flex-col gap-1.5">
            <StatLine label="CE Top-3" stat={data.summary.CE} />
            <StatLine label="PE Top-3" stat={data.summary.PE} />
            <StatLine label="Rest (ranks 4+ survivors)" stat={data.summary.rest} />
            <p className="text-[12px] text-muted-foreground mt-2 leading-relaxed">
              Direction-signed spot returns from the 9:20 pick to the latest follow-up (10:00 / 10:30 / 11:30 IST).
              Premium returns only where the ATM premium was actually captured live. Tune weights in{" "}
              <code className="font-mono">lib/config/picks.ts</code> from this table — small samples will mislead, so
              treat the first weeks as provisional.
            </p>
          </CardContent>
        </Card>
      )}

      {data.days.map((day) => (
        <Card key={day.date} className="rounded-xl border border-border shadow-none">
          <CardHeader className="px-6 pt-6 pb-3">
            <CardTitle className="text-[16px] font-semibold tracking-tight">
              {day.date}
              <span className="text-muted-foreground font-normal text-sm ml-2">9:20 picks → follow-ups</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="px-6 pb-5 flex flex-col gap-1.5">
            <StatLine label="CE" stat={day.CE} />
            <StatLine label="PE" stat={day.PE} />
            <StatLine label="Rest" stat={day.rest} />
            <div className="overflow-x-auto mt-3">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-[12px] uppercase tracking-wider text-muted-foreground">Dir</TableHead>
                    <TableHead className="text-[12px] uppercase tracking-wider text-muted-foreground">Symbol</TableHead>
                    <TableHead className="text-right text-[12px] uppercase tracking-wider text-muted-foreground">Rank</TableHead>
                    <TableHead className="text-right text-[12px] uppercase tracking-wider text-muted-foreground">Spot ret</TableHead>
                    <TableHead className="text-right text-[12px] uppercase tracking-wider text-muted-foreground">Premium ret</TableHead>
                    <TableHead className="text-right text-[12px] uppercase tracking-wider text-muted-foreground hidden sm:table-cell">As of</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {[...day.entries]
                    .sort((a, b) => (a.rank || 99) - (b.rank || 99))
                    .map((e) => (
                      <TableRow key={`${e.direction}-${e.symbol}-${e.rank}`} className="border-t border-border">
                        <TableCell className={cn("font-semibold text-sm", e.direction === "CE" ? "text-semantic-up" : "text-semantic-down")}>
                          {e.direction}
                        </TableCell>
                        <TableCell className="font-medium text-sm">{e.symbol}</TableCell>
                        <TableCell className="text-right font-mono text-sm tabular-nums text-muted-foreground">
                          {e.rank >= 1 ? `#${e.rank}` : "rest"}
                        </TableCell>
                        <TableCell className={cn("text-right font-mono text-sm tabular-nums", pctClass(e.spotReturnPct))}>
                          {fmtPct(e.spotReturnPct)}
                        </TableCell>
                        <TableCell className={cn("text-right font-mono text-sm tabular-nums", pctClass(e.premiumReturnPct))}>
                          {fmtPct(e.premiumReturnPct)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm tabular-nums text-muted-foreground hidden sm:table-cell">
                          {e.followupSlot ?? "—"}
                        </TableCell>
                      </TableRow>
                    ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
