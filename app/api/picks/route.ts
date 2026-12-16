import { NextResponse } from "next/server";
import { computePicks } from "@/lib/picks/server";
import { NseUpstreamError } from "@/lib/nse/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/picks — full Phase 2–5 pipeline server-side:
 * gates → quadrant → sector confluence → normalized scoring → Top-3 CE/PE.
 * Response carries provenance (`asOf`, `stale`, `provisional`, `meta`) so
 * the UI can show exactly how much data was real.
 */
export async function GET() {
  try {
    const payload = await computePicks();
    return NextResponse.json(payload, {
      headers: {
        "Cache-Control": "private, no-store",
        "X-Picks-As-Of": payload.asOf,
      },
    });
  } catch (err) {
    if (err instanceof NseUpstreamError) {
      return NextResponse.json(
        { error: err.message, code: err.code, upstreamStatus: err.upstreamStatus },
        { status: err.code === "NSE_RATE_LIMITED" ? 429 : 502 },
      );
    }
    console.error("[api/picks] failed:", err);
    return NextResponse.json({ error: String(err), code: "PICKS_FAILED" }, { status: 500 });
  }
}
