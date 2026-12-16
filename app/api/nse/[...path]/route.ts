import { NextRequest, NextResponse } from "next/server";
import { fetchNseServer, isAllowedNsePath, NseUpstreamError } from "@/lib/nse/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUS_BY_CODE: Record<NseUpstreamError["code"], number> = {
  NSE_BLOCKED: 502,
  NSE_RATE_LIMITED: 429,
  NSE_NON_JSON: 502,
  NSE_UPSTREAM: 502,
  NSE_TIMEOUT: 504,
};

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { path } = await params;
  const pathStr = path.join("/");
  const searchParams = request.nextUrl.searchParams.toString();
  const pathWithQuery = `${pathStr}${searchParams ? `?${searchParams}` : ""}`;

  if (!isAllowedNsePath(pathWithQuery)) {
    return NextResponse.json(
      { error: "Endpoint not allowlisted", code: "NOT_ALLOWLISTED" },
      { status: 404 },
    );
  }

  try {
    const { data, meta } = await fetchNseServer(pathWithQuery);
    const ttlSeconds = pathWithQuery.startsWith("snapshot-derivatives") ? 20 : 30;

    return NextResponse.json(data, {
      headers: {
        // Provenance for "as of HH:MM:SS" UI labels and stale detection.
        "X-NSE-Fetched-At": new Date(meta.fetchedAt).toISOString(),
        "X-NSE-Stale": meta.stale ? "1" : "0",
        "X-NSE-Cached": meta.cached ? "1" : "0",
        "Cache-Control": `public, s-maxage=${ttlSeconds}, stale-while-revalidate=60`,
      },
    });
  } catch (err) {
    if (err instanceof NseUpstreamError) {
      const status = STATUS_BY_CODE[err.code] ?? 502;
      const headers: Record<string, string> = {};
      if (err.code === "NSE_RATE_LIMITED") headers["Retry-After"] = "30";
      return NextResponse.json(
        {
          error: err.message,
          code: err.code,
          upstreamStatus: err.upstreamStatus,
        },
        { status, headers },
      );
    }
    return NextResponse.json(
      { error: "Failed to fetch from NSE API", code: "NSE_UPSTREAM" },
      { status: 502 },
    );
  }
}
