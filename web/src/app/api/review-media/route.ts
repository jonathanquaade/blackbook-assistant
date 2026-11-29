import { NextResponse, type NextRequest } from "next/server";
import { requireOwner } from "@/lib/live/guard";
import { reviewStore } from "@/lib/live/review-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Owner-only. Signs a fresh link only for a file on a page that is in Needs Review right now. */
export async function GET(request: NextRequest) {
  const denied = await requireOwner(request.headers);
  if (denied) return denied;
  const page = request.nextUrl.searchParams.get("page") ?? "";
  const file = request.nextUrl.searchParams.get("file") ?? "";
  if (!/^[0-9a-f-]{32,36}$/.test(page) || !file) return new NextResponse(null, { status: 400 });
  try {
    const url = await reviewStore().signedUrl(page, file);
    if (!url) return new NextResponse(null, { status: 404 });
    return NextResponse.redirect(url, { status: 302, headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return new NextResponse(null, { status: 503 });
  }
}
