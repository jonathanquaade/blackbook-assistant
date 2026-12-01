import { NextResponse } from "next/server";
import { writebackDeps } from "@/lib/live/writeback-service";
import { requireReviewer, resolveWriteback, unlistedWriteBot } from "@/lib/live/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

/** Owner-only: whether Review decisions are shadow ("off"), planned only ("dry") or saved ("on", pilot ids only). Only the pilot size is shown, never the ids. */
export async function GET(request: Request) {
  const access = await requireReviewer(request.headers);
  if ("denied" in access) return access.denied;
  const deps = writebackDeps();
  const { mode, pilot } = await resolveWriteback(deps.botId);
  if (mode !== "dry") {
    // Setup help: the write key is set but its bot id is not in the committed list. The id is not a secret
    // (it is committed config once listed); the key itself is never returned.
    const writeBotId = await unlistedWriteBot(deps.botId);
    if (writeBotId) return NextResponse.json({ mode: "off", reason: "write bot not listed", writeBotId }, { headers: NO_STORE });
  }
  return NextResponse.json({ mode, pilotCount: pilot?.length ?? 0 }, { headers: NO_STORE });
}
