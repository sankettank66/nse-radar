import { fetchNseServer, fetchNseTextServer } from "@/lib/nse/server";
import { toIST } from "@/lib/ist";

/**
 * Reference data for Phase 2 gates: F&O ban list + today's results calendar.
 *
 * Both feeds are best-effort by nature (probed 2026-12-17):
 *   - `/api/reportMWList` returned HTTP 404 from this network. If NSE
 *     restores/moves it, set NSE_BANLIST_PATH; until a fetch succeeds the
 *     result is `available: false` and the gate is skipped *visibly* —
 *     never treated as "no stocks are banned".
 *   - `corporates-financial-results?index=equities` returned `[]` after
 *     hours (data appears purged nightly), so an empty response is also
 *     reported as unavailable rather than "no results today".
 */

export interface BanListResult {
  available: boolean;
  symbols: Set<string>;
  source: string;
}

const BANLIST_PATH = process.env.NSE_BANLIST_PATH ?? "reportMWList";

export function parseBanListText(text: string): Set<string> {
  const symbols = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const first = line.split(",")[0]?.trim().toUpperCase();
    if (first && /^[A-Z0-9&.-]{1,30}$/.test(first) && !/^SYMBOL$/i.test(first) && !/^DATE$/i.test(first)) {
      symbols.add(first);
    }
  }
  return symbols;
}

export async function getBanList(): Promise<BanListResult> {
  try {
    const { text, status } = await fetchNseTextServer(BANLIST_PATH);
    if (status !== 200) return { available: false, symbols: new Set(), source: BANLIST_PATH };
    const symbols = parseBanListText(text);
    if (symbols.size === 0) return { available: false, symbols, source: BANLIST_PATH };
    return { available: true, symbols, source: BANLIST_PATH };
  } catch {
    return { available: false, symbols: new Set(), source: BANLIST_PATH };
  }
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function nseDateLabels(dateIST: Date): string[] {
  const ist = toIST(dateIST);
  const d = ist.getUTCDate();
  const m = MONTHS_SHORT[ist.getUTCMonth()];
  const y = ist.getUTCFullYear();
  const mm = String(ist.getUTCMonth() + 1).padStart(2, "0");
  return [`${d}-${m}-${y}`, `${String(d).padStart(2, "0")}-${m}-${y}`, `${y}-${mm}-${String(d).padStart(2, "0")}`, `${d}/${mm}/${y}`];
}

export interface ResultsTodayResult {
  available: boolean;
  symbols: Set<string>;
}

type ResultRow = Record<string, unknown>;

function pickSymbol(row: ResultRow): string | null {
  const v = row.symbol ?? row.Symbol ?? row.SYMBOL ?? null;
  return typeof v === "string" && v ? v.toUpperCase() : null;
}

function pickDateText(row: ResultRow): string {
  for (const k of ["date", "resultsDate", "dateOfResults", "announcementDate", "boardMeetingDate", "exDate", "dateOfBoardMeeting"]) {
    const v = row[k];
    if (typeof v === "string" && v) return v;
  }
  return "";
}

export async function getResultsTodaySymbols(now: Date): Promise<ResultsTodayResult> {
  try {
    const { data, meta } = await fetchNseServer<unknown>("corporates-financial-results?index=equities");
    if (meta.stale) return { available: false, symbols: new Set() };
    const rows = (Array.isArray(data) ? data : []) as ResultRow[];
    if (rows.length === 0) return { available: false, symbols: new Set() };
    const labels = nseDateLabels(now);
    const symbols = new Set<string>();
    for (const row of rows) {
      const sym = pickSymbol(row);
      if (!sym) continue;
      const dateText = pickDateText(row);
      if (labels.some((l) => dateText.includes(l))) symbols.add(sym);
    }
    return { available: true, symbols };
  } catch {
    return { available: false, symbols: new Set() };
  }
}
