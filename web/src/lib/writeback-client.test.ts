import assert from "node:assert/strict";
import test from "node:test";
import { NotionWriteError, writeNotion } from "./live/notion-write";
import { answerQuestion, decide, decisionPayload, emptyQueue, markSent, markSync, saveEdits, setKnow, unsyncedIds, undo, confirmField } from "./review-queue";

const UUID = /^[0-9a-f-]{36}$/;

test("a decision mints its id once and the payload is rebuilt identically for a retry", () => {
  let state = saveEdits(emptyQueue, "e1", { Rating: "5" });
  state = answerQuestion(state, "e1", 0, "LinkedIn?", "None");
  state = confirmField(state, "e1", "Capabilities", "mostly web", "Web design", true);
  state = setKnow(state, "e1", "Met at a talk.");
  state = markSent(decide(state, "e1", "approve", ""), "e1", "1. LinkedIn?", true);
  const id = state.decisions.e1.id!;
  assert.match(id, UUID);
  const a = decisionPayload(state, "e1")!;
  const b = decisionPayload(markSync(state, "e1", id, "pending", "down"), "e1")!;
  assert.deepEqual(a, b);
  assert.equal(a.decisionId, id);
  assert.equal(a.seenOpenQuestions, "1. LinkedIn?");
  assert.deepEqual(a.edits, { Rating: "5" });
  assert.deepEqual(a.confirmations, [{ field: "Capabilities" }]);
  assert.equal(a.know, "Met at a talk.");
  assert.equal(a.answers[0].answer, "None");
});

test("know text goes only with Approve, and Reject carries no answers", () => {
  let state = answerQuestion(setKnow(emptyQueue, "e1", "Friend."), "e1", 0, "Rating?", "5");
  assert.equal(decisionPayload(markSent(decide(state, "e1", "request-changes", "more"), "e1", "", true), "e1")!.know, "");
  state = markSent(decide(state, "e1", "reject", "no"), "e1", "", true);
  const payload = decisionPayload(state, "e1")!;
  assert.deepEqual(payload.answers, []);
  assert.deepEqual(payload.confirmations, []);
  assert.equal(payload.know, "");
});

test("shadow decisions are never marked as needing sync, and a stale answer cannot overwrite a newer decision", () => {
  const shadow = markSent(decide(emptyQueue, "e1", "approve", ""), "e1", "", false);
  assert.equal(shadow.decisions.e1.sync, undefined);
  assert.deepEqual(unsyncedIds(shadow), []);
  const first = markSent(decide(emptyQueue, "e1", "approve", ""), "e1", "", true);
  const oldId = first.decisions.e1.id!;
  const second = markSent(decide(first, "e1", "reject", ""), "e1", "", true);
  assert.equal(markSync(second, "e1", oldId, "saved").decisions.e1.sync, "pending");
  assert.deepEqual(unsyncedIds(second), ["e1"]);
  assert.deepEqual(unsyncedIds(markSync(second, "e1", second.decisions.e1.id!, "saved")), []);
  assert.deepEqual(unsyncedIds(markSync(second, "e1", second.decisions.e1.id!, "failed", "x")), ["e1"]);
  assert.deepEqual(unsyncedIds(markSync(second, "e1", second.decisions.e1.id!, "conflict", "x")), []);
});

test("undo keeps the id of the decision it removes available to the caller", () => {
  const state = markSent(decide(emptyQueue, "e1", "approve", ""), "e1", "", true);
  const id = state.decisions.e1.id;
  const result = undo(state);
  assert.equal(result.id, "e1");
  assert.equal(state.decisions.e1.id, id);
  assert.equal(result.state.decisions.e1, undefined);
});

// ---- the write client: never retried blind, no secrets in errors ----

async function withFetch(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>, run: (calls: { url: string; method: string; auth: string }[]) => Promise<void>) {
  const calls: { url: string; method: string; auth: string }[] = [];
  const real = globalThis.fetch;
  const key = process.env.NOTION_WRITE_API_KEY;
  process.env.NOTION_WRITE_API_KEY = "secret-write-key";
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), method: String(init.method), auth: String((init.headers as Record<string, string>).Authorization) });
    const next = responses.shift() ?? { status: 500 };
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: next.headers });
  }) as typeof fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = real;
    if (key === undefined) delete process.env.NOTION_WRITE_API_KEY;
    else process.env.NOTION_WRITE_API_KEY = key;
  }
}

test("a 429 is retried after its retry-after, a 5xx PATCH is not retried", async () => {
  await withFetch([{ status: 429, headers: { "retry-after": "0" } }, { status: 200, body: { ok: true } }], async (calls) => {
    await writeNotion.patchPage("11111111-1111-4111-8111-111111111111", { Rating: { select: null } });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "PATCH");
    assert.equal(calls[0].auth, "Bearer secret-write-key");
  });
  await withFetch([{ status: 503 }, { status: 200 }], async (calls) => {
    await assert.rejects(() => writeNotion.patchPage("11111111-1111-4111-8111-111111111111", {}), (error: unknown) => {
      assert.ok(error instanceof NotionWriteError);
      assert.equal(error.status, 503);
      assert.ok(!error.message.includes("secret-write-key") && !/[0-9a-f]{8}-/.test(error.message), "no key or page id in errors");
      return true;
    });
    assert.equal(calls.length, 1);
  });
});

test("comments are listed across pages and the write key is required", async () => {
  await withFetch(
    [
      { status: 200, body: { results: [{ id: "a", rich_text: [] }], has_more: true, next_cursor: "c2" } },
      { status: 200, body: { results: [{ id: "b", rich_text: [] }], has_more: false, next_cursor: null } },
    ],
    async (calls) => {
      assert.deepEqual((await writeNotion.listComments("11111111-1111-4111-8111-111111111111")).map((item) => item.id), ["a", "b"]);
      assert.ok(calls[1].url.includes("start_cursor=c2"));
    },
  );
  const key = process.env.NOTION_WRITE_API_KEY;
  delete process.env.NOTION_WRITE_API_KEY;
  const root = process.env.BLACKBOOK_REPO_ROOT;
  process.env.BLACKBOOK_REPO_ROOT = "/nonexistent-root-for-test";
  try {
    await assert.rejects(() => writeNotion.botId());
  } finally {
    if (key !== undefined) process.env.NOTION_WRITE_API_KEY = key;
    if (root === undefined) delete process.env.BLACKBOOK_REPO_ROOT;
    else process.env.BLACKBOOK_REPO_ROOT = root;
  }
});
