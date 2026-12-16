"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import {
  fetchSectorStocks,
  fetchOISpurts,
  fetchNseWithMeta,
} from "@/lib/api";
import type { SectorIndex, SectorStock, OISpurtEntry } from "@/lib/types";
import { isMarketOpen } from "@/lib/utils";

interface UseNseDataOptions {
  refreshInterval?: number;
}

interface UseNseDataReturn {
  sectors: SectorIndex[];
  stocks: SectorStock[];
  oiSpurts: OISpurtEntry[];
  selectedSector: string | null;
  setSelectedSector: (sector: string | null) => void;
  loading: boolean;
  refreshing: boolean;
  stocksLoading: boolean;
  error: string | null;
  lastUpdated: Date | null;
  /** Server-reported upstream fetch time (X-NSE-Fetched-At) for the sector payload. */
  dataAsOf: Date | null;
  /** True when the proxy served stale cache after an upstream failure. */
  stale: boolean;
  refresh: () => void;
}

export function useNseData(
  options: UseNseDataOptions = {}
): UseNseDataReturn {
  const { refreshInterval = 60_000 } = options;

  const [sectors, setSectors] = useState<SectorIndex[]>([]);
  const [stocks, setStocks] = useState<SectorStock[]>([]);
  const [oiSpurts, setOiSpurts] = useState<OISpurtEntry[]>([]);
  const [selectedSector, setSelectedSector] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [stocksLoading, setStocksLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [dataAsOf, setDataAsOf] = useState<Date | null>(null);
  const [stale, setStale] = useState(false);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadSectors = useCallback(async () => {
    try {
      const { data, meta } = await fetchNseWithMeta<SectorIndex[]>(
        "/api/nse/heatmap-index?type=Sectoral%20Indices"
      );
      setSectors(data);
      setError(null);
      setDataAsOf(meta.fetchedAt ?? new Date());
      setStale(meta.stale);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to fetch sector data"
      );
    }
  }, []);

  const loadOiSpurts = useCallback(async () => {
    try {
      const data = await fetchOISpurts();
      setOiSpurts(data.data);
    } catch {
      // OI spurts failure is non-critical
    }
  }, []);

  const loadAll = useCallback(async (isInitial = false) => {
    if (isInitial) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }
    await Promise.all([loadSectors(), loadOiSpurts()]);
    setLastUpdated(new Date());
    setLoading(false);
    setRefreshing(false);
  }, [loadSectors, loadOiSpurts]);

  const refresh = useCallback(() => {
    loadAll(false);
  }, [loadAll]);

  useEffect(() => {
    loadAll(true);

    if (isMarketOpen()) {
      intervalRef.current = setInterval(() => loadAll(false), refreshInterval);
    }

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
      }
    };
  }, [loadAll, refreshInterval]);

  useEffect(() => {
    if (!selectedSector) {
      setStocks([]);
      return;
    }

    setStocksLoading(true);
    fetchSectorStocks(selectedSector)
      .then((data) => setStocks(data))
      .catch(() => setStocks([]))
      .finally(() => setStocksLoading(false));
  }, [selectedSector]);

  return {
    sectors,
    stocks,
    oiSpurts,
    selectedSector,
    setSelectedSector,
    loading,
    refreshing,
    stocksLoading,
    error,
    lastUpdated,
    dataAsOf,
    stale,
    refresh,
  };
}
