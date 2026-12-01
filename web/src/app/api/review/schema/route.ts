import { NextResponse } from "next/server";
import { requireReviewer } from "@/lib/live/access";
import { editSchema } from "@/lib/live/review-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_STORE = { "Cache-Control": "private, no-store" };

/** Owner-only, read-only: the editable field set and option lists, straight from the Notion schema. */
export async function GET(request: Request) {
  const access = await requireReviewer(request.headers);
  if ("denied" in access) return access.denied;
  try {
    return NextResponse.json({ fields: await editSchema() }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "The Notion schema could not be read." }, { status: 503, headers: NO_STORE });
  }
}
