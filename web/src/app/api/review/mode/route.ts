import { NextResponse } from "next/server";
import { writebackDeps } from "@/lib/live/writeback-service";
import { requireReviewer, resolveWriteback } from "@/lib/live/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

/** Owner-only: whether Review decisions are shadow ("off"), planned only ("dry") or saved ("on", pilot ids only). Only the pilot size is shown, never the ids. */
export async function GET(request: Request) {
  const access = await requireReviewer(request.headers);
  if ("denied" in access) return access.denied;
  const { mode, pilot } = await resolveWriteback(writebackDeps().botId);
  return NextResponse.json({ mode, pilotCount: pilot?.length ?? 0 }, { headers: NO_STORE });
}
