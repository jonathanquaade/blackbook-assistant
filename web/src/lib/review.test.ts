import assert from "node:assert/strict";
import test from "node:test";
import { requireOwner } from "./live/guard";
import type { NotionPage } from "./live/projection";
import { createReviewStore, orderReview, projectReviewEntry, type RankedEntry } from "./live/review";
import { linkHref } from "./live/review-schema";
import { slimManifest, slimVerdict } from "./live/review-sidecar";

const rich = (value: string) => (value ? [{ plain_text: value }] : []);
const ID = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const future = () => new Date(Date.now() + 3_600_000).toISOString();
function page(n: number, extra: { status?: string; notes?: string; images?: string[]; edited?: string; archived?: boolean; relation?: string[] } = {}): NotionPage {
  return {
    id: ID(n),
    last_edited_time: extra.edited ?? "2026-11-01T00:00:00.000Z",
    archived: extra.archived,
    properties: {
      Name: { type: "title", title: rich(`Entry ${n}`) },
      "Entry Status": { type: "select", select: { name: extra.status ?? "Needs Review" } },
      Rating: { type: "select", select: null },
      Type: { type: "select", select: { name: "Person" } },
      Capabilities: { type: "multi_select", multi_select: [{ name: "Type design" }] },
      "Work Status": { type: "select", select: { name: "Freelance" } },
      Location: { type: "multi_select", multi_select: [{ name: "Germany" }] },
      Size: { type: "select", select: { name: "1" } },
      Autonomy: { type: "select", select: { name: "3" } },
      "AI Notes": { type: "rich_text", rich_text: rich("Senior, hedged.") },
      "Open Questions": { type: "rich_text", rich_text: rich("1. Rating?") },
      Source: { type: "rich_text", rich_text: rich("Web clipper") },
      Notes: { type: "rich_text", rich_text: rich(extra.notes ?? "") },
      "Day Rate": { type: "number", number: 987654 },
      Email: { type: "email", email: "private@example.com" },
      Website: { type: "url", url: "https://example.com" },
      Instagram: { type: "url", url: "javascript:alert(1)" },
      "Works At": { type: "relation", relation: (extra.relation ?? []).map((id) => ({ id })) },
      "Works At Link": { type: "url", url: "https://www.acme.test/about" },
      Images: {
        type: "files",
        files: (extra.images ?? ["a.jpg"]).map((name) => ({ name, type: "file", file: { url: `https://files.test/${name}?sig=1`, expiry_time: future() } })),
      },
    },
  };
}
const side = (verdict: string | null = null, files: string[] = []) => ({
  verdict,
  manifest: files.map((file) => ({ file, caption: `Project ${file}`, link: "https://example.com/p" })),
});

test("order: Notes first, then reviewer pass, then image count, then newest edit", () => {
  const make = (id: number, hasNotes: boolean, verdict: string | null, images: string[], edited: string): RankedEntry =>
    projectReviewEntry(page(id, { images, edited, notes: hasNotes ? "x" : "" }), side(verdict, images), {});
  const ranked = orderReview([
    make(1, false, "pass", ["a", "b", "c"], "2026-01-01T00:00:00Z"),
    make(2, false, null, ["a", "b", "c", "d", "e"], "2026-11-01T00:00:00Z"),
    make(3, true, null, ["a"], "2026-01-01T00:00:00Z"),
    make(4, false, "pass", ["a", "b", "c"], "2026-06-01T00:00:00Z"),
    make(5, false, "fail", ["a"], "2026-12-01T00:00:00Z"),
  ]).map((item) => item.entry.name);
  assert.deepEqual(ranked, ["Entry 3", "Entry 4", "Entry 1", "Entry 2", "Entry 5"]);
});

test("projection never carries Notes, Day Rate or Email, and rejects unsafe links", () => {
  const ranked = projectReviewEntry(page(1, { notes: "SECRET NOTE TEXT" }), side("pass", ["a.jpg"]), {});
  assert.equal(ranked.hasNotes, true);
  const json = JSON.stringify(ranked.entry);
  for (const leak of ["SECRET NOTE TEXT", "987654", "private@example.com", "Day Rate"]) assert.ok(!json.includes(leak), leak);
  // the data is the stored string, whatever it is; whether it may become a link is decided where it is rendered
  assert.ok(/^javascript:/.test(ranked.entry.instagram ?? ""));
  assert.equal(linkHref(ranked.entry.instagram), null, "an unsafe stored link is never an href");
  assert.equal(ranked.entry.employerHost, "acme.test");
  assert.equal(ranked.entry.items[0].caption, "Project a.jpg");
  assert.equal(ranked.entry.autonomy, "3");
  assert.ok(!("hasNotes" in ranked.entry));
});

test("sidecar keeps only the verdict word and allow-listed manifest fields", () => {
  assert.equal(slimVerdict({ verdict: "pass", checks: [{ evidence: "private reasoning" }] }), "pass");
  assert.equal(slimVerdict(null), null);
  const slim = slimManifest([{ file: "a.jpg", caption: "C", source_url: "https://x", captured_at: "d", rejected: true }]);
  assert.deepEqual(slim, [{ file: "a.jpg", caption: "C", rejected: true }]);
});

test("store serves only Needs Review pages, caches 60 s, and paginates", async () => {
  let loads = 0;
  let t = 1_000_000;
  const pages = [page(1), page(2, { status: "Verified" }), page(3, { status: "Rejected" }), page(4, { archived: true }), page(5, { notes: "n" })];
  const store = createReviewStore({
    load: async () => (loads++, pages),
    retrieve: async (id) => pages.find((p) => p.id === id)!,
    employerName: async () => null,
    sidecar: () => side(),
    now: () => t,
  });
  const first = await store.page(0, 1);
  assert.deepEqual(first.entries.map((e) => e.name), ["Entry 5"]);
  assert.equal(first.total, 2);
  assert.equal(first.nextOffset, 1);
  const second = await store.page(1, 1);
  assert.deepEqual(second.entries.map((e) => e.name), ["Entry 1"]);
  assert.equal(second.nextOffset, null);
  assert.equal(loads, 1);
  t += 61_000;
  await store.page(0, 5);
  assert.equal(loads, 2);
});

test("review-media signs only files on pages currently in Needs Review", async () => {
  const pages = [page(1), page(2, { status: "Verified" }), page(3, { status: "Rejected" }), page(4, { archived: true })];
  const store = createReviewStore({ load: async () => pages, retrieve: async (id) => pages.find((p) => p.id === id)!, employerName: async () => null, sidecar: () => side() });
  assert.match((await store.signedUrl(ID(1), "a.jpg")) ?? "", /^https:\/\/files\.test\/a\.jpg/);
  for (const n of [2, 3, 4]) assert.equal(await store.signedUrl(ID(n), "a.jpg"), null, `page ${n}`);
  assert.equal(await store.signedUrl(ID(1), "other.jpg"), null);
  assert.equal(await store.signedUrl(ID(99), "a.jpg"), null);
});

test("a page that leaves Needs Review stops being signable after the cache window", async () => {
  let t = 5_000_000;
  let current = [page(1)];
  const store = createReviewStore({ load: async () => current, retrieve: async (id) => current.find((p) => p.id === id)!, employerName: async () => null, sidecar: () => side(), now: () => t });
  assert.ok(await store.signedUrl(ID(1), "a.jpg"));
  current = [page(1, { status: "Verified" })];
  t += 61_000;
  assert.equal(await store.signedUrl(ID(1), "a.jpg"), null);
});

test("a failed Notion read fails closed instead of reusing old data", async () => {
  let t = 1;
  let fail = false;
  const store = createReviewStore({ load: async () => { if (fail) throw new Error("down"); return [page(1)]; }, retrieve: async () => page(1), employerName: async () => null, sidecar: () => side(), now: () => t });
  assert.equal((await store.page(0, 5)).total, 1);
  fail = true;
  t += 61_000;
  await assert.rejects(store.page(0, 5));
});

test("owner gating: no credentials means 401, live mode off means 404", async () => {
  const original = process.env.BLACKBOOK_OWNER_PASSWORD;
  const originalLoop = process.env.BLACKBOOK_ALLOW_HTTP_LOOPBACK;
  try {
    process.env.BLACKBOOK_OWNER_PASSWORD = "review-test-password-123";
    process.env.BLACKBOOK_ALLOW_HTTP_LOOPBACK = "1";
    const headers = new Headers({ host: "127.0.0.1:3000" });
    assert.equal((await requireOwner(headers))?.status, 401);
    headers.set("authorization", "Basic " + Buffer.from("jonathan:review-test-password-123").toString("base64"));
    assert.equal(await requireOwner(headers), null);
    delete process.env.BLACKBOOK_OWNER_PASSWORD;
    assert.equal((await requireOwner(new Headers()))?.status, 404);
  } finally {
    if (original === undefined) delete process.env.BLACKBOOK_OWNER_PASSWORD;
    else process.env.BLACKBOOK_OWNER_PASSWORD = original;
    if (originalLoop === undefined) delete process.env.BLACKBOOK_ALLOW_HTTP_LOOPBACK;
    else process.env.BLACKBOOK_ALLOW_HTTP_LOOPBACK = originalLoop;
  }
});

test("employer names are looked up only for the served slice", async () => {
  const asked: string[] = [];
  const pages = [1, 2, 3].map((n) => page(n, { relation: [ID(100 + n)] }));
  const store = createReviewStore({
    load: async () => pages,
    retrieve: async (id) => pages.find((p) => p.id === id)!,
    employerName: async (id) => (asked.push(id), "Acme Studio"),
    sidecar: () => side(),
  });
  const slice = await store.page(0, 2);
  assert.equal(slice.entries[0].employer, "Acme Studio");
  assert.equal(asked.length, 2);
});

test("a page that left Needs Review inside the cache window is not signed", async () => {
  let live = page(1);
  const store = createReviewStore({ load: async () => [page(1)], retrieve: async () => live, employerName: async () => null, sidecar: () => side() });
  await store.page(0, 5);
  live = page(1, { status: "Verified" });
  const fresh = createReviewStore({ load: async () => [page(1)], retrieve: async () => live, employerName: async () => null, sidecar: () => side() });
  assert.equal(await fresh.signedUrl(ID(1), "a.jpg"), null);
});

test("a served entry carries when the server read it live from Notion, so the browser can tell a stale snapshot", async () => {
  const t = 7_000_000;
  const pages = [page(1)];
  const store = createReviewStore({ load: async () => pages, retrieve: async (id) => pages.find((p) => p.id === id)!, employerName: async () => null, sidecar: () => side(), now: () => t });
  const served = await store.page(0, 5);
  assert.equal(served.entries[0].confirmedAt, t);
});
