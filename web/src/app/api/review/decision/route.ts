import { NextResponse } from "next/server";
import { pilotAllows, requireReviewer, resolveWriteback } from "@/lib/live/access";
import { applyDecision } from "@/lib/live/writeback";
import { checkDecision, readBody } from "@/lib/live/writeback-request";
import { writebackDeps } from "@/lib/live/writeback-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * Owner-only (admin) decision writeback. Called only by the owner pressing Approve, Request changes or Reject
 * in Review. Mode off: 403, no Notion call. Dry: the planned diff, no write. On: writes, but only for the pilot
 * page ids. Responses carry field names and a state word, never Notes, before-values or question text.
 */
export async function POST(request: Request) {
  const access = await requireReviewer(request.headers);
  if ("denied" in access) return access.denied;
  const config = await resolveWriteback(writebackDeps().botId);
  if (config.mode === "off") return NextResponse.json({ state: "shadow" }, { status: 403, headers: NO_STORE });
  const parsed = await readBody(request, checkDecision);
  if (!parsed.ok) return NextResponse.json({ state: "invalid", error: parsed.error }, { status: parsed.status, headers: NO_STORE });
  if (!pilotAllows(config, parsed.value.entryId)) return NextResponse.json({ state: "shadow", reason: "pilot" }, { status: 403, headers: NO_STORE });
  const outcome = await applyDecision(writebackDeps(), parsed.value, config.mode);
  return NextResponse.json(outcome.body, { status: outcome.http, headers: NO_STORE });
}
