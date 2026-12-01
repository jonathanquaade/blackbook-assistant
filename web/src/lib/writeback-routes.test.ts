import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WRITEBACK_BOT_IDS } from "./live/writeback-contract";
import { canReview, normaliseId, pilotAllows, resolveWriteback, writebackConfig, writeKey } from "./live/access";
import { setWritebackDepsForTest } from "./live/writeback-service";
import { GET as modeRoute } from "../app/api/review/mode/route";
import { POST as decisionRoute } from "../app/api/review/decision/route";
import { POST as undoRoute } from "../app/api/review/undo/route";
import { BOT, createFakeNotion, DECISION, ID, makePage } from "./writeback-fake";

const PASSWORD = "writeback-test-password-123";
const ENV = ["VERCEL_ENV", "NOTION_API_KEY", "BLACKBOOK_OWNER_PASSWORD", "BLACKBOOK_ALLOW_HTTP_LOOPBACK", "BLACKBOOK_REPO_ROOT", "BLACKBOOK_WRITEBACK", "BLACKBOOK_WRITEBACK_IDS", "NOTION_WRITE_API_KEY", "BLACKBOOK_WRITEBACK_BOT_IDS"] as const;

/** Lists fake bot ids as the committed contract list for one run. */
async function withCommitted(ids: string[], run: () => Promise<void> | void) {
  const before = WRITEBACK_BOT_IDS.splice(0, WRITEBACK_BOT_IDS.length, ...ids);
  try {
    await run();
  } finally {
    WRITEBACK_BOT_IDS.splice(0, WRITEBACK_BOT_IDS.length, ...before);
  }
}
async function withEnv(values: Partial<Record<(typeof ENV)[number], string>>, run: () => Promise<void> | void) {
  const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  for (const name of ENV) delete process.env[name];
  Object.assign(process.env, { BLACKBOOK_OWNER_PASSWORD: PASSWORD, BLACKBOOK_ALLOW_HTTP_LOOPBACK: "1", BLACKBOOK_REPO_ROOT: mkdtempSync(path.join(os.tmpdir(), "wb-")) }, values);
  try {
    await run();
  } finally {
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    setWritebackDepsForTest(undefined);
  }
}

const auth = (user = "jonathan", password = PASSWORD) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
const post = (url: string, body: unknown, authorization: string | null = auth()) =>
  new Request(`http://127.0.0.1:3000${url}`, {
    method: "POST",
    headers: { host: "127.0.0.1:3000", ...(authorization ? { authorization } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const get = (url: string, authorization: string | null = auth()) =>
  new Request(`http://127.0.0.1:3000${url}`, { headers: { host: "127.0.0.1:3000", ...(authorization ? { authorization } : {}) } });

const body = (n = 1, d = 1, over: Record<string, unknown> = {}) => ({
  decisionId: DECISION(d), entryId: ID(n), action: "approve", note: "", edits: { Rating: "5", Familiarity: "Met or spoken", "Worked Together": "Once", "Work With?": "Yes" },
  base: { Rating: null, Familiarity: "Don't know them", "Worked Together": "Never", "Work With?": "Unvetted" },
  seenOpenQuestions: "", answers: [], confirmations: [], know: "", ...over,
});

test("canReview is true only for an admin session", () => {
  assert.equal(canReview({ user: "jonathan", role: "admin" }), true);
  assert.equal(canReview(null), false);
  assert.equal(canReview(undefined), false);
  assert.equal(canReview({ user: "x", role: "viewer" } as never), false);
});

test("the kill switch: off unless exactly dry or 1, and 1 needs a write key; the pilot list is optional", async () => {
  for (const flag of [undefined, "", "0", "true", "yes", "DRY"]) await withEnv(flag === undefined ? {} : { BLACKBOOK_WRITEBACK: flag, NOTION_WRITE_API_KEY: "k", BLACKBOOK_WRITEBACK_IDS: ID(1) }, () => assert.equal(writebackConfig().mode, "off", String(flag)));
  await withEnv({ BLACKBOOK_WRITEBACK: "dry" }, () => assert.deepEqual(writebackConfig(), { mode: "dry", pilot: null }));
  await withEnv({ BLACKBOOK_WRITEBACK: "1", BLACKBOOK_WRITEBACK_IDS: ID(1) }, () => assert.equal(writebackConfig().mode, "off")); // no key at all
  // no pilot list (unset or empty): every Needs Review entry may be written
  for (const ids of [undefined, "", " , "]) {
    await withEnv({ BLACKBOOK_WRITEBACK: "1", NOTION_WRITE_API_KEY: "k", ...(ids === undefined ? {} : { BLACKBOOK_WRITEBACK_IDS: ids }) }, () => {
      const config = writebackConfig();
      assert.deepEqual(config, { mode: "on", pilot: null });
      assert.equal(pilotAllows(config, ID(1)), true);
      assert.equal(pilotAllows(config, ID(9)), true);
    });
  }
  // the write key falls back to the shared NOTION_API_KEY, and NOTION_WRITE_API_KEY wins when both are set
  await withEnv({ BLACKBOOK_WRITEBACK: "1", NOTION_API_KEY: "shared" }, () => {
    assert.equal(writebackConfig().mode, "on");
    assert.equal(writeKey(), "shared");
  });
  await withEnv({ BLACKBOOK_WRITEBACK: "1", NOTION_API_KEY: "shared", NOTION_WRITE_API_KEY: "own" }, () => assert.equal(writeKey(), "own"));
  // previews share the key but never write: 1 behaves as dry, flagged for the banner; Production and non-Vercel go live
  for (const vercel of ["preview", "development"]) {
    await withEnv({ VERCEL_ENV: vercel, BLACKBOOK_WRITEBACK: "1", NOTION_API_KEY: "shared", BLACKBOOK_WRITEBACK_IDS: ID(1) }, () => {
      const config = writebackConfig();
      assert.deepEqual(config, { mode: "dry", pilot: null, preview: true }, vercel);
      assert.equal(pilotAllows(config, ID(1)), true); // dry plans, never writes
    });
  }
  await withEnv({ VERCEL_ENV: "production", BLACKBOOK_WRITEBACK: "1", NOTION_API_KEY: "shared" }, () => assert.equal(writebackConfig().mode, "on"));
  await withEnv({ BLACKBOOK_WRITEBACK: "1", NOTION_WRITE_API_KEY: "k", BLACKBOOK_WRITEBACK_IDS: ` ${ID(1).toUpperCase()}, ${ID(2).replace(/-/g, "")} ` }, () => {
    const config = writebackConfig();
    assert.equal(config.mode, "on");
    assert.deepEqual(config.pilot, [normaliseId(ID(1)), normaliseId(ID(2))]);
    assert.equal(pilotAllows(config, ID(1)), true);
    assert.equal(pilotAllows(config, ID(2)), true);
    assert.equal(pilotAllows(config, ID(3)), false);
  });
});

test("owner-only matrix on all three routes: 404 without live mode, 401 without or with wrong credentials", async () => {
  const routes = [
    () => decisionRoute(post("/api/review/decision", body())),
    () => undoRoute(post("/api/review/undo", { decisionId: DECISION(1), entryId: ID(1) })),
    () => modeRoute(get("/api/review/mode")),
  ];
  await withEnv({}, async () => {
    delete process.env.BLACKBOOK_OWNER_PASSWORD;
    for (const call of routes) assert.equal((await call()).status, 404);
  });
  await withEnv({ BLACKBOOK_WRITEBACK: "dry" }, async () => {
    const calls = [
      (a: string | null) => decisionRoute(post("/api/review/decision", body(), a)),
      (a: string | null) => undoRoute(post("/api/review/undo", { decisionId: DECISION(1), entryId: ID(1) }, a)),
      (a: string | null) => modeRoute(get("/api/review/mode", a)),
    ];
    for (const call of calls) {
      assert.equal((await call(null)).status, 401);
      assert.equal((await call(auth("jonathan", "wrong-password-xxxx"))).status, 401);
      assert.equal((await call(auth("someone-else"))).status, 401, "no other user path");
    }
    const fake = createFakeNotion([makePage(ID(1))]);
    setWritebackDepsForTest(fake.deps);
    await decisionRoute(post("/api/review/decision", body(), null));
    assert.equal(fake.calls.length, 0, "an unauthenticated call never reaches Notion");
  });
});

test("mode off: 403 shadow and no Notion call at all", async () => {
  await withEnv({}, async () => {
    const fake = createFakeNotion([makePage(ID(1))]);
    setWritebackDepsForTest(fake.deps);
    const response = await decisionRoute(post("/api/review/decision", body()));
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { state: "shadow" });
    assert.equal((await undoRoute(post("/api/review/undo", { decisionId: DECISION(1), entryId: ID(1) }))).status, 403);
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(await (await modeRoute(get("/api/review/mode"))).json(), { mode: "off", pilotCount: 0 });
  });
});

test("mode dry: returns the planned diff, never writes, undo is closed", async () => {
  await withEnv({ BLACKBOOK_WRITEBACK: "dry" }, async () => {
    const fake = createFakeNotion([makePage(ID(1))]);
    setWritebackDepsForTest(fake.deps);
    const response = await decisionRoute(post("/api/review/decision", body()));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const json = (await response.json()) as { state: string; plan: { fields: { name: string }[] } };
    assert.equal(json.state, "dry");
    assert.ok(json.plan.fields.some((field) => field.name === "Rating"));
    assert.equal(fake.writes().length, 0);
    assert.equal((await undoRoute(post("/api/review/undo", { decisionId: DECISION(1), entryId: ID(1) }))).status, 403);
  });
});

test("mode on: only pilot ids are written; the rest stay shadow", async () => {
  await withCommitted([BOT], () => withEnv({ BLACKBOOK_WRITEBACK: "1", NOTION_WRITE_API_KEY: "k", BLACKBOOK_WRITEBACK_IDS: ID(1) }, async () => {
    const fake = createFakeNotion([makePage(ID(1)), makePage(ID(2))]);
    setWritebackDepsForTest(fake.deps);
    const other = await decisionRoute(post("/api/review/decision", body(2, 2)));
    assert.equal(other.status, 403);
    assert.equal(fake.writes().length, 0);
    const ok = await decisionRoute(post("/api/review/decision", body(1, 1)));
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { state: string }).state, "saved");
    const mode = await (await modeRoute(get("/api/review/mode"))).json();
    assert.deepEqual(mode, { mode: "on", pilotCount: 1 });
    assert.ok(!JSON.stringify(mode).includes(ID(1).slice(-12)), "the pilot ids are never sent to the browser");
    const undone = await undoRoute(post("/api/review/undo", { decisionId: DECISION(1), entryId: ID(1) }));
    assert.equal(((await undone.json()) as { state: string }).state, "saved");
    assert.equal((await undoRoute(post("/api/review/undo", { decisionId: DECISION(2), entryId: ID(2) }))).status, 403);
  }));
});

test("request validation: bad ids, bad shapes, oversize and invalid JSON are refused before Notion", async () => {
  await withEnv({ BLACKBOOK_WRITEBACK: "dry" }, async () => {
    const fake = createFakeNotion([makePage(ID(1))]);
    setWritebackDepsForTest(fake.deps);
    const cases: [unknown, number][] = [
      [{ ...body(), decisionId: "not-a-uuid" }, 400],
      [{ ...body(), entryId: "../../etc" }, 400],
      [{ ...body(), action: "verify" }, 400],
      [{ ...body(), edits: { Rating: 5 } }, 400],
      [{ ...body(), answers: [{ question: "q", answer: "a", questionIndex: -1 }] }, 400],
      [{ ...body(), note: "x".repeat(5000) }, 400],
      ["not json", 400],
      [JSON.stringify({ ...body(), know: "x".repeat(70_000) }), 413],
    ];
    for (const [payload, status] of cases) assert.equal((await decisionRoute(post("/api/review/decision", payload))).status, status, JSON.stringify(payload).slice(0, 60));
    assert.equal(fake.calls.length, 0);
  });
});

test("live mode is refused unless the write key's own bot id is in the committed list", async () => {
  const live = { BLACKBOOK_WRITEBACK: "1", NOTION_WRITE_API_KEY: "k", BLACKBOOK_WRITEBACK_IDS: ID(1) };
  let asked = 0;
  const bot = (id: string) => async () => (asked++, id);
  // the committed list is empty today, so nothing is live
  await withEnv(live, async () => {
    assert.equal((await resolveWriteback(bot(BOT))).mode, "off");
    const fake = createFakeNotion([makePage(ID(1))]);
    setWritebackDepsForTest(fake.deps);
    assert.equal((await decisionRoute(post("/api/review/decision", body()))).status, 403);
    assert.equal((await undoRoute(post("/api/review/undo", { decisionId: DECISION(1), entryId: ID(1) }))).status, 403);
    assert.equal(fake.writes().length, 0);
    assert.deepEqual(await (await modeRoute(get("/api/review/mode"))).json(), { mode: "off", reason: "write bot not listed", writeBotId: BOT });
  });
  // a different integration's id: refused
  await withCommitted(["someone-else"], () => withEnv(live, async () => assert.equal((await resolveWriteback(bot(BOT))).mode, "off")));
  // the id cannot be read: refused
  await withCommitted([BOT], () => withEnv(live, async () => assert.equal((await resolveWriteback(async () => { throw new Error("down"); })).mode, "off")));
  // listed: live, with the pilot
  await withCommitted(["x", BOT], () => withEnv(live, async () => {
    const config = await resolveWriteback(bot(BOT));
    assert.equal(config.mode, "on");
    assert.deepEqual(config.pilot, [normaliseId(ID(1))]);
  }));
  // case and dashes do not matter, on either side
  await withCommitted([BOT.toUpperCase()], () => withEnv(live, async () => assert.equal((await resolveWriteback(bot(BOT.replace(/(.{8})(.{4})/, "$1-$2-")))).mode, "on")));
  // an env var can never stand in for the committed list: empty committed list + env = refused
  await withCommitted([], () => withEnv({ ...live, BLACKBOOK_WRITEBACK_BOT_IDS: BOT }, async () => assert.equal((await resolveWriteback(bot(BOT))).mode, "off")));
  // setup: key set, id not listed: the owner-only mode route hands back the bot id (never the key)
  await withCommitted([], () => withEnv({ BLACKBOOK_WRITEBACK: "1", NOTION_WRITE_API_KEY: "secret-write-key" }, async () => {
    setWritebackDepsForTest(createFakeNotion([makePage(ID(1))]).deps);
    const text = JSON.stringify(await (await modeRoute(get("/api/review/mode"))).json());
    assert.deepEqual(JSON.parse(text), { mode: "off", reason: "write bot not listed", writeBotId: BOT });
    assert.ok(!text.includes("secret-write-key"));
  }));
  // once listed, the id is no longer offered
  await withCommitted([BOT], () => withEnv({ BLACKBOOK_WRITEBACK: "1", NOTION_WRITE_API_KEY: "k" }, async () => {
    setWritebackDepsForTest(createFakeNotion([makePage(ID(1))]).deps);
    assert.deepEqual(await (await modeRoute(get("/api/review/mode"))).json(), { mode: "on", pilotCount: 0, all: true });
  }));
  // dry and off never ask Notion who the bot is
  asked = 0;
  await withEnv({ BLACKBOOK_WRITEBACK: "dry" }, async () => assert.equal((await resolveWriteback(bot(BOT))).mode, "dry"));
  await withEnv({}, async () => assert.equal((await resolveWriteback(bot(BOT))).mode, "off"));
  assert.equal(asked, 0);
});

test("no pilot list: every Needs Review entry is written, and the mode route says so", async () => {
  await withCommitted([BOT], () => withEnv({ BLACKBOOK_WRITEBACK: "1", NOTION_WRITE_API_KEY: "k" }, async () => {
    const fake = createFakeNotion([makePage(ID(1)), makePage(ID(2))]);
    setWritebackDepsForTest(fake.deps);
    for (const n of [1, 2]) {
      const response = await decisionRoute(post("/api/review/decision", body(n, n)));
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { state: string }).state, "saved");
    }
    assert.ok(fake.writes().length > 0);
    assert.deepEqual(await (await modeRoute(get("/api/review/mode"))).json(), { mode: "on", pilotCount: 0, all: true });
  }));
});

test("a Vercel preview with BLACKBOOK_WRITEBACK=1 plans but never writes, and the mode route flags it", async () => {
  await withCommitted([BOT], () => withEnv({ VERCEL_ENV: "preview", BLACKBOOK_WRITEBACK: "1", NOTION_API_KEY: "shared-key" }, async () => {
    const fake = createFakeNotion([makePage(ID(1))]);
    setWritebackDepsForTest(fake.deps);
    const response = await decisionRoute(post("/api/review/decision", body(1, 1)));
    assert.equal(((await response.json()) as { state: string }).state, "dry");
    assert.equal(fake.writes().length, 0);
    assert.deepEqual(await (await modeRoute(get("/api/review/mode"))).json(), { mode: "dry", pilotCount: 0, preview: true });
    assert.equal((await resolveWriteback(async () => BOT)).mode, "dry");
  }));
});
