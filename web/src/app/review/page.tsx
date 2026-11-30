import { headers } from "next/headers";
import { LiveReview } from "@/components/live-review";
import { Review } from "@/components/review";
import { ownerPassword } from "@/lib/live/auth";
import { requireOwner } from "@/lib/live/guard";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export default async function ReviewPage() {
  // Without live mode this is the public fixture sandbox, unchanged.
  if (!ownerPassword()) return <Review />;
  // Real entries: gated here as well as in proxy.ts.
  if (await requireOwner(await headers())) return <p>Blackbook owner access required.</p>;
  return <LiveReview />;
}
