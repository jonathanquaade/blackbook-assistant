import { headers } from "next/headers";
import { Explore } from "@/components/explore";
import { LiveShortlist } from "@/components/live-shortlist";
import { ownerPassword } from "@/lib/live/auth";
import { requireOwner } from "@/lib/live/guard";
import { shortlistSource } from "@/lib/shortlist-source";

export const dynamic = "force-dynamic";

export default async function ShortlistPage() {
  // Live mode shows real, eligible people only. Fixture profiles never render there.
  if (shortlistSource(!!ownerPassword()) === "demo") return <Explore shortlistOnly />;
  if (await requireOwner(await headers())) return <p>Blackbook owner access required.</p>;
  return <LiveShortlist />;
}
