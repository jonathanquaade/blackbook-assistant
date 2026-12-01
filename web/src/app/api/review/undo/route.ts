import { NextResponse } from "next/server";
import { pilotAllows, requireReviewer, resolveWriteback } from "@/lib/live/access";
import { applyUndo } from "@/lib/live/writeback";
import { checkUndo, readBody } from "@/lib/live/writeback-request";
import { writebackDeps } from "@/lib/live/writeback-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_STORE = { "Cache-Control": "private, no-store" };

/** Owner-only (admin) Undo of one saved decision, from the logged before snapshot. Only in mode on. */
export async function POST(request: Request) {
  const access = await requireReviewer(request.headers);
  if ("denied" in access) return access.denied;
  const config = await resolveWriteback(writebackDeps().botId);
  if (config.mode !== "on") return NextResponse.json({ state: "shadow" }, { status: 403, headers: NO_STORE });
  const parsed = await readBody(request, checkUndo);
  if (!parsed.ok) return NextResponse.json({ state: "invalid", error: parsed.error }, { status: parsed.status, headers: NO_STORE });
  if (!pilotAllows(config, parsed.value.entryId)) return NextResponse.json({ state: "shadow", reason: "pilot" }, { status: 403, headers: NO_STORE });
  const outcome = await applyUndo(writebackDeps(), parsed.value);
  return NextResponse.json(outcome.body, { status: outcome.http, headers: NO_STORE });
}
