/**
 * Benchmark on the bundled index (Vercel path), split into tuning and held-out halves.
 * Strong top-5 hit: an expected entry (grade 2 or 3, present in the index) is in the first five
 * results AND that result's tier is "strong". Writes JSON to the path given as argv[2], if any.
 * Needs .blackbook-index/ (npm run build:index, read-only against Notion, or --from-backup).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
  return rows as Row[];
}

type Row = { half: string; mode: string; answerable: boolean; hit: boolean };
const score = (rows: Row[], half: string, mode: string) => {
  const set = rows.filter((r) => r.half === half && r.mode === mode && r.answerable);
  return `${set.filter((r) => r.hit).length} of ${set.length}`;
};

/**
 * Baseline: the same script run in a detached worktree of origin/main (so main's own brief.ts and
 * search code), sharing this checkout's node_modules and bundled index. Skipped with NO_BASELINE=1.
 */
function mainBaseline(): Row[] | null {
  if (process.env.NO_BASELINE) return null;
  const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-main-"));
  const tree = path.join(dir, "tree");
  const out = path.join(dir, "rows.json");
  try {
    execFileSync("git", ["worktree", "add", "--detach", tree, "origin/main"], { cwd: top, stdio: "ignore" });
    for (const link of ["node_modules", ".blackbook-index"]) fs.symlinkSync(path.join(top, "web", link), path.join(tree, "web", link));
    fs.copyFileSync(path.join(top, "web/scripts/eval-location.ts"), path.join(tree, "web/scripts/eval-location.ts"));
    fs.copyFileSync(path.join(top, "web/src/lib/live/benchmark-split.ts"), path.join(tree, "web/src/lib/live/benchmark-split.ts"));
    execFileSync("npx", ["tsx", "scripts/eval-location.ts", out], { cwd: path.join(tree, "web"), stdio: "ignore", env: { ...process.env, NO_BASELINE: "1" } });
    return JSON.parse(fs.readFileSync(out, "utf8"));
  } catch (error) {
    console.error("baseline from origin/main failed:", (error as Error).message);
    return null;
  } finally {
    try { execFileSync("git", ["worktree", "remove", "--force", tree], { cwd: top, stdio: "ignore" }); } catch { /* temp dir only */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().then((rows) => {
  const base = mainBaseline();
  for (const half of ["tuning", "heldout"])
    for (const mode of ["keyword", "hybrid"])
      console.log(`${half} ${mode}: branch ${score(rows, half, mode)}${base ? `, main ${score(base, half, mode)}` : ""} answerable briefs with a strong top-5 hit`);
  process.exit(0);
}, (error) => { console.error(error); process.exit(1); });
