/**
 * Benchmark on the bundled index (Vercel path), split into tuning and held-out halves.
 * Strong top-5 hit: an expected entry (grade 2 or 3, present in the index) is in the first five
 * results AND that result's tier is "strong". Writes JSON to the path given as argv[2], if any.
 * Needs .blackbook-index/ (npm run build:index, read-only against Notion, or --from-backup).
 */
import fs from "node:fs";
import path from "node:path";
import { readBundle } from "../src/lib/live/bundle";
import { benchmarkHalf } from "../src/lib/live/benchmark-split";
import { embedQuery } from "../src/lib/live/embed";
import { runBundledSearch } from "../src/lib/live/service";
import { repoRoot } from "../src/lib/live/paths";

const norm = (value: string) => value.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]/g, "");

async function main() {
  const index = readBundle();
  if (!index) throw new Error("No bundled index; run npm run build:index first.");
  const eligibility = {
    ids: new Set(index.entries.flatMap((entry) => entry.pageIds)),
    ratings: new Map(index.entries.map((entry) => [entry.id, entry.rating ?? 0])),
    checkedAt: Date.now(),
  };
  const deps = { index: () => index, eligibility: async () => eligibility, embed: embedQuery, embedTimeoutMs: 60_000 };
  const benchmark = JSON.parse(fs.readFileSync(path.join(repoRoot(), "blackbook", "shortlist-benchmark.json"), "utf8"));
  const extra: { id: string; brief: string }[] = process.env.EXTRA_BRIEFS ? JSON.parse(fs.readFileSync(process.env.EXTRA_BRIEFS, "utf8")) : [];
  const indexed = new Set(index.entries.map((entry) => norm(entry.name)));
  await runBundledSearch({ query: "warm up the model" }, deps);
  const rows: unknown[] = [];
  for (const mode of ["keyword", "hybrid"] as const)
    for (const brief of benchmark.briefs as { id: string; brief: string; expected: { name: string; grade: number }[] }[]) {
      const result = await runBundledSearch({ query: brief.brief, mode }, deps);
      const top = result.results.slice(0, 5);
      const expected = brief.expected.filter((item) => item.grade >= 2 && indexed.has(norm(item.name)));
      rows.push({
        id: brief.id, half: benchmarkHalf(brief.id), mode, answerable: expected.length > 0,
        hit: top.some((item) => item.tier === "strong" && expected.some((e) => norm(e.name) === norm(item.name))),
        ineligible: result.results.filter((item) => item.rating !== 4 && item.rating !== 5).length,
        filter: result.brief.locations, boost: (result.brief as { boostLocations?: string[] }).boostLocations ?? [],
        top: top.map((item) => item.name),
      });
    }
  for (const brief of extra) {
    const result = await runBundledSearch({ query: brief.brief, mode: "hybrid" }, deps);
    rows.push({ id: brief.id, half: "example", mode: "hybrid", brief: brief.brief, filter: result.brief.locations,
      boost: (result.brief as { boostLocations?: string[] }).boostLocations ?? [], top: result.results.slice(0, 5).map((item) => item.name), count: result.results.length });
  }
  if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(rows, null, 1));
  for (const half of ["tuning", "heldout"])
    for (const mode of ["keyword", "hybrid"]) {
      const set = (rows as { half: string; mode: string; answerable: boolean; hit: boolean }[]).filter((r) => r.half === half && r.mode === mode && r.answerable);
      console.log(`${half} ${mode}: ${set.filter((r) => r.hit).length} of ${set.length} answerable briefs with a strong top-5 hit`);
    }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
