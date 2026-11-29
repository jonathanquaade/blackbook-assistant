import { NextResponse, type NextRequest } from "next/server";
import { requireOwner } from "@/lib/live/guard";
import { reviewStore } from "@/lib/live/review-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_STORE = { "Cache-Control": "private, no-store" };

/** Owner-only, read-only: one slice of the ordered Needs Review queue. */
export async function GET(request: NextRequest) {
  const denied = await requireOwner(request.headers);
  if (denied) return denied;
  if (request.nextUrl.searchParams.get("ids") === "1") {
    try {
      const ids = await reviewStore().ids();
      return NextResponse.json({ total: ids.length, ids }, { headers: NO_STORE });
    } catch {
      return NextResponse.json({ error: "The review queue could not be read from Notion." }, { status: 503, headers: NO_STORE });
    }
  }
  const offset = Number(request.nextUrl.searchParams.get("offset") ?? 0);
  const limit = Number(request.nextUrl.searchParams.get("limit") ?? 12);
  try {
    return NextResponse.json(await reviewStore().page(offset, limit), { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "The review queue could not be read from Notion." }, { status: 503, headers: NO_STORE });
  }
}
