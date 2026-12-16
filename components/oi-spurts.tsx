"use client";

import { useState } from "react";
import type { OISpurtEntry } from "@/lib/types";
import { formatPercent, formatPrice, formatVolume, getChangeColor } from "@/lib/utils";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useSort } from "@/hooks/use-sort";

interface OISpurtsProps {
  data: OISpurtEntry[];
}

const DEFAULT_VISIBLE = 25;

export function OISpurts({ data }: OISpurtsProps) {
  const [showAll, setShowAll] = useState(false);
  const { sortedData, sort, toggleSort } = useSort(data ?? []);
  if (!data || data.length === 0) return null;

  // Default view: strongest OI moves only (compact). "Show all" restores the
  // full 200+ row table with sorting.
  const visibleData = showAll
    ? sortedData
    : [...sortedData].sort((a, b) => Math.abs(b.avgInOI) - Math.abs(a.avgInOI)).slice(0, DEFAULT_VISIBLE);

  function SortIcon({ columnKey }: { columnKey: string }) {
    if (sort.key !== columnKey) return <span className="ml-1 text-muted-foreground/30">↕</span>;
    return <span className="ml-1 text-foreground">{sort.direction === "asc" ? "↑" : "↓"}</span>;
  }

  return (
    <Card className="rounded-xl border border-border shadow-none">
      <CardHeader className="px-6 pt-6 pb-4">
        <CardTitle className="text-[18px] font-semibold tracking-tight">
          OI Spurts
          <span className="text-muted-foreground font-normal text-sm ml-2">
            {visibleData.length} of {data.length}
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        <div className="overflow-x-auto scrollbar-hide">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead
                  className="cursor-pointer select-none text-[13px] font-semibold uppercase tracking-wider text-muted-foreground"
                  onClick={() => toggleSort("symbol")}
                >
                  Symbol <SortIcon columnKey="symbol" />
                </TableHead>
                <TableHead
                  className="cursor-pointer select-none text-right text-[13px] font-semibold uppercase tracking-wider text-muted-foreground hidden sm:table-cell"
                  onClick={() => toggleSort("underlyingValue")}
                >
                  Underlying <SortIcon columnKey="underlyingValue" />
                </TableHead>
                <TableHead
                  className="cursor-pointer select-none text-right text-[13px] font-semibold uppercase tracking-wider text-muted-foreground"
                  onClick={() => toggleSort("latestOI")}
                >
                  OI <SortIcon columnKey="latestOI" />
                </TableHead>
                <TableHead
                  className="cursor-pointer select-none text-right text-[13px] font-semibold uppercase tracking-wider text-muted-foreground"
                  onClick={() => toggleSort("changeInOI")}
                >
                  Chg <SortIcon columnKey="changeInOI" />
                </TableHead>
                <TableHead
                  className="cursor-pointer select-none text-right text-[13px] font-semibold uppercase tracking-wider text-muted-foreground"
                  onClick={() => toggleSort("avgInOI")}
                >
                  Chg% <SortIcon columnKey="avgInOI" />
                </TableHead>
                <TableHead
                  className="cursor-pointer select-none text-right text-[13px] font-semibold uppercase tracking-wider text-muted-foreground hidden sm:table-cell"
                  onClick={() => toggleSort("volume")}
                >
                  Volume <SortIcon columnKey="volume" />
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleData.map((entry, i) => (
                <TableRow key={i} className="border-t border-border hover:bg-muted/50">
                  <TableCell className="font-medium text-sm">
                    {entry.symbol}
                  </TableCell>
                  <TableCell className="text-right font-mono text-sm tabular-nums text-muted-foreground hidden sm:table-cell">
                    {formatPrice(entry.underlyingValue)}
                  </TableCell>
                  <TableCell className="text-right font-mono text-sm tabular-nums">
                    {formatVolume(entry.latestOI)}
                  </TableCell>
                  <TableCell className="text-right font-mono text-sm tabular-nums">
                    <span className={getChangeColor(entry.changeInOI)}>
                      {entry.changeInOI >= 0 ? "+" : ""}
                      {formatVolume(Math.abs(entry.changeInOI))}
                    </span>
                  </TableCell>
                  <TableCell className="text-right font-mono text-sm tabular-nums">
                    <span className={getChangeColor(entry.avgInOI)}>
                      {formatPercent(entry.avgInOI)}
                    </span>
                  </TableCell>
                  <TableCell className="text-right font-mono text-sm tabular-nums text-muted-foreground hidden sm:table-cell">
                    {formatVolume(entry.volume)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        {data.length > DEFAULT_VISIBLE && (
          <div className="px-6 py-3 border-t border-border">
            <button
              onClick={() => setShowAll((v) => !v)}
              className="text-sm font-medium text-primary hover:underline cursor-pointer"
            >
              {showAll ? `Show top ${DEFAULT_VISIBLE} only` : `Show all ${data.length} rows`}
            </button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
