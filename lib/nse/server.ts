/**
 * Server-only module: never import from client components (it reads
 * process.env and keeps module-level caches). No `server-only` package is
 * installed in this repo, so this is enforced by convention + review.
 *
 * Server-side NSE fetcher.
 *
 * NSE's public endpoints sit behind a cookie/challenge layer: a bare fetch
 * with a User-Agent works sometimes, then starts returning 401/403 or an
 * HTML challenge page, especially from datacenter IPs (Vercel). This module:
 *   1. Bootstraps session cookies from https://www.nseindia.com/ and reuses
 *      them (refreshed on 401/403, and proactively after ~20 min).
 *   2. Dedupes concurrent identical requests (single in-flight promise).
 *   3. Caches per-URL for 20–60s in memory (per warm serverless instance).
 *   4. Retries 429/5xx/network errors with exponential backoff + jitter.
 *   5. Falls back to STALE cached data on total failure, flagged via meta —
 *      callers (snapshot capture) must refuse to persist stale data.
 *
 * Honest limits: in-memory cache is per-instance, not shared across Vercel
 * regions/invocations. NSE may still block datacenter IPs outright (403 with
 * an HTML page); cookies+backoff reduce, not eliminate, that risk.
 */

export interface NseFetchMeta {
  /** When the data was actually fetched from NSE (epoch ms). */
  fetchedAt: number;
  /** True if served from cache past its TTL after upstream failure. */
  stale: boolean;
  /** True if served from cache within TTL (no upstream call made). */
  cached: boolean;
  /** Upstream path+query that produced this data. */
  source: string;
}

export class NseUpstreamError extends Error {
  readonly code: "NSE_BLOCKED" | "NSE_RATE_LIMITED" | "NSE_NON_JSON" | "NSE_UPSTREAM" | "NSE_TIMEOUT";
  readonly upstreamStatus: number | null;

  constructor(
    code: NseUpstreamError["code"],
    message: string,
    upstreamStatus: number | null = null,
  ) {
    super(message);
    this.code = code;
    this.upstreamStatus = upstreamStatus;
  }
}

// NSE's canonical domain is now nseindia.in (nseindia.com 301s there and
// issues session cookies for .nseindia.in). Verified 2026-12-17: Node fetch
// to www.nseindia.com/api/* hangs until timeout from this network, while
// www.nseindia.in/api/* returns 200 in ~100ms with the bootstrapped cookie.
// Overridable in case the working domain differs from Vercel's egress.
const NSE_BASE = (process.env.NSE_BASE_URL ?? "https://www.nseindia.in").replace(/\/$/, "");
const USER_AGENT =
  process.env.NSE_USER_AGENT ??
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const COOKIE_TTL_MS = 20 * 60_000;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_ATTEMPTS = 3;
const CACHE_CAP = 200;

/** Endpoints this app is allowed to proxy. Anything else is rejected. */
const ALLOWED_PREFIXES = [
  "heatmap-index",
  "heatmap-symbols",
  "live-analysis-oi-spurts-underlyings",
  "live-analysis-oi-spurts-contracts",
  "live-analysis-most-active-underlying",
  "snapshot-derivatives-equity",
  "option-chain-indices",
  "option-chain-equities",
  "quote-derivatives",
  // Headline indices incl. INDIA VIX (heatmap type=Indices returns [] —
  // verified 2026-12-17; allIndices is the endpoint the NSE site uses).
  "allIndices",
  // Scheduled-results calendar (empty after hours — treated as unavailable).
  "corporates-financial-results",
] as const;

export function isAllowedNsePath(path: string): boolean {
  return ALLOWED_PREFIXES.some((p) => path === p || path.startsWith(`${p}?`));
}

function ttlForPath(path: string): number {
  if (path.startsWith("snapshot-derivatives-equity")) return 20_000;
  if (path.startsWith("option-chain")) return 30_000;
  return 30_000;
}

interface CacheEntry {
  data: unknown;
  fetchedAt: number;
  ttlMs: number;
}

interface State {
  cache: Map<string, CacheEntry>;
  inflight: Map<string, Promise<{ data: unknown; meta: NseFetchMeta }>>;
  cookie: string | null;
  cookiePromise: Promise<string> | null;
  cookieExpiresAt: number;
}

const globalForNse = globalThis as unknown as { __nseState?: State };
const state: State =
  globalForNse.__nseState ??
  (globalForNse.__nseState = {
    cache: new Map(),
    inflight: new Map(),
    cookie: null,
    cookiePromise: null,
    cookieExpiresAt: 0,
  });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function invalidateCookie(): void {
  state.cookie = null;
  state.cookieExpiresAt = 0;
}

async function bootstrapCookie(): Promise<string> {
  if (state.cookie && Date.now() < state.cookieExpiresAt) return state.cookie;
  if (state.cookiePromise) return state.cookiePromise;

  state.cookiePromise = (async () => {
    const res = await fetch(`${NSE_BASE}/`, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "follow",
    });

    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [res.headers.get("set-cookie") ?? ""].filter(Boolean);

    const cookie = setCookies
      .map((c) => c.split(";")[0].trim())
      .filter(Boolean)
      .join("; ");

    if (!cookie) {
      throw new NseUpstreamError(
        "NSE_BLOCKED",
        `NSE homepage returned no session cookie (HTTP ${res.status})`,
        res.status,
      );
    }

    state.cookie = cookie;
    state.cookieExpiresAt = Date.now() + COOKIE_TTL_MS;
    return cookie;
  })();

  try {
    return await state.cookiePromise;
  } finally {
    state.cookiePromise = null;
  }
}

async function fetchOnce(pathWithQuery: string, cookie: string): Promise<Response> {
  return fetch(`${NSE_BASE}/api/${pathWithQuery}`, {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: `${NSE_BASE}/`,
      Cookie: cookie,
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: "follow",
  });
}

async function fetchWithRetry<T>(pathWithQuery: string): Promise<T> {
  let lastError: unknown = null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const backoff = 400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
      await sleep(backoff);
    }

    try {
      const cookie = await bootstrapCookie();
      const res = await fetchOnce(pathWithQuery, cookie);

      if (res.status === 401 || res.status === 403) {
        // Session rejected (or IP challenged) — drop cookie, re-bootstrap, retry.
        invalidateCookie();
        lastError = new NseUpstreamError(
          "NSE_BLOCKED",
          `NSE returned ${res.status} for ${pathWithQuery}`,
          res.status,
        );
        continue;
      }
      if (res.status === 429) {
        lastError = new NseUpstreamError(
          "NSE_RATE_LIMITED",
          `NSE rate-limited ${pathWithQuery}`,
          429,
        );
        continue;
      }
      if (res.status >= 500) {
        lastError = new NseUpstreamError(
          "NSE_UPSTREAM",
          `NSE returned ${res.status} for ${pathWithQuery}`,
          res.status,
        );
        continue;
      }
      if (!res.ok) {
        throw new NseUpstreamError(
          "NSE_UPSTREAM",
          `NSE returned ${res.status} for ${pathWithQuery}`,
          res.status,
        );
      }

      // NSE challenge pages often come back as HTTP 200 HTML.
      try {
        return (await res.json()) as T;
      } catch {
        invalidateCookie();
        lastError = new NseUpstreamError(
          "NSE_NON_JSON",
          `NSE returned a non-JSON response for ${pathWithQuery} (possible challenge page)`,
          res.status,
        );
        continue;
      }
    } catch (err) {
      if (err instanceof NseUpstreamError && err.code === "NSE_UPSTREAM" && err.upstreamStatus !== null && err.upstreamStatus < 500) {
        throw err; // deterministic 4xx (not 401/403/429) — retrying won't help
      }
      if (err instanceof DOMException && err.name === "TimeoutError") {
        lastError = new NseUpstreamError("NSE_TIMEOUT", `NSE fetch timed out for ${pathWithQuery}`);
      } else if (err instanceof NseUpstreamError) {
        lastError = err;
      } else {
        lastError = new NseUpstreamError(
          "NSE_UPSTREAM",
          `Failed to fetch ${pathWithQuery}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  throw lastError ?? new NseUpstreamError("NSE_UPSTREAM", `Failed to fetch ${pathWithQuery}`);
}

function cacheSet(key: string, entry: CacheEntry): void {
  if (state.cache.size >= CACHE_CAP) {
    const oldest = state.cache.keys().next().value;
    if (oldest !== undefined) state.cache.delete(oldest);
  }
  state.cache.set(key, entry);
}

/**
 * Fetch an allowlisted NSE API path with cookie bootstrap, retry/backoff,
 * in-memory TTL caching, in-flight dedupe, and stale fallback.
 * Returns the payload plus provenance meta (`fetchedAt`, `stale`).
 */
export async function fetchNseServer<T>(
  pathWithQuery: string,
): Promise<{ data: T; meta: NseFetchMeta }> {
  const pathOnly = pathWithQuery.split("?")[0];
  if (!isAllowedNsePath(pathWithQuery)) {
    throw new NseUpstreamError("NSE_UPSTREAM", `Path not allowlisted: ${pathOnly}`, 404);
  }

  const cached = state.cache.get(pathWithQuery);
  if (cached && Date.now() - cached.fetchedAt < cached.ttlMs) {
    return {
      data: cached.data as T,
      meta: { fetchedAt: cached.fetchedAt, stale: false, cached: true, source: pathWithQuery },
    };
  }

  const inflight = state.inflight.get(pathWithQuery);
  if (inflight) {
    const result = await inflight;
    return { data: result.data as T, meta: result.meta };
  }

  const promise = (async () => {
    try {
      const data = await fetchWithRetry<unknown>(pathWithQuery);
      const fetchedAt = Date.now();
      cacheSet(pathWithQuery, { data, fetchedAt, ttlMs: ttlForPath(pathWithQuery) });
      return {
        data,
        meta: { fetchedAt, stale: false, cached: false, source: pathWithQuery } satisfies NseFetchMeta,
      };
    } catch (err) {
      const stale = state.cache.get(pathWithQuery);
      if (stale) {
        return {
          data: stale.data,
          meta: {
            fetchedAt: stale.fetchedAt,
            stale: true,
            cached: true,
            source: pathWithQuery,
          } satisfies NseFetchMeta,
        };
      }
      throw err;
    } finally {
      state.inflight.delete(pathWithQuery);
    }
  })();

  state.inflight.set(pathWithQuery, promise);
  const result = await promise;
  return { data: result.data as T, meta: result.meta };
}

/**
 * Raw-text variant for non-JSON upstream files (e.g. the F&O ban list CSV).
 * Same cookie bootstrap; single attempt family with backoff. The path is
 * server-controlled (fixed internal paths / env override), never user input.
 */
export async function fetchNseTextServer(pathWithQuery: string): Promise<{ text: string; status: number }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250));
    try {
      const cookie = await bootstrapCookie();
      const res = await fetch(`${NSE_BASE}/api/${pathWithQuery}`, {
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/csv, text/plain, */*",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: `${NSE_BASE}/`,
          Cookie: cookie,
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: "follow",
      });
      if (res.status === 401 || res.status === 403) {
        invalidateCookie();
        lastError = new NseUpstreamError("NSE_BLOCKED", `NSE returned ${res.status} for ${pathWithQuery}`, res.status);
        continue;
      }
      const text = await res.text();
      return { text, status: res.status };
    } catch (err) {
      lastError = err instanceof NseUpstreamError
        ? err
        : new NseUpstreamError("NSE_UPSTREAM", `Failed to fetch ${pathWithQuery}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw lastError ?? new NseUpstreamError("NSE_UPSTREAM", `Failed to fetch ${pathWithQuery}`);
}

/** Test/diagnostic hook: drop cookie + cache. Not used by request handlers. */
export function __resetNseServerStateForTests(): void {
  state.cache.clear();
  state.inflight.clear();
  invalidateCookie();
}
