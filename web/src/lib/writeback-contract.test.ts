import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { repoRoot } from "./live/paths";
import { CONTRACT_SNAPSHOT, WRITABLE, WRITEBACK_BOT_IDS } from "./live/writeback-contract";
import { EDITABLE } from "./live/review-schema";

const contract = JSON.parse(readFileSync(path.join(repoRoot(), "blackbook", "writeback-contract.json"), "utf8"));
const src = path.resolve(import.meta.dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
const sources = files(src).filter((file) => !/\.test\.ts$/.test(file) && !file.endsWith("writeback-fake.ts"));
const rel = (file: string) => path.relative(src, file).split(path.sep).join("/");
const read = (file: string) => readFileSync(file, "utf8");

test("the web allow-list equals blackbook/writeback-contract.json", () => {
  assert.deepEqual(CONTRACT_SNAPSHOT.editable_fields, contract.editable_fields);
  assert.deepEqual(CONTRACT_SNAPSHOT.judgment_fields, contract.judgment_fields);
  assert.deepEqual(CONTRACT_SNAPSHOT.owner_properties, contract.owner_properties);
  assert.deepEqual(CONTRACT_SNAPSHOT.never_written, contract.never_written);
  assert.deepEqual(CONTRACT_SNAPSHOT.entry_status, contract.entry_status);
  assert.equal(CONTRACT_SNAPSHOT.timezone, contract.timezone);
  assert.deepEqual([...WRITEBACK_BOT_IDS], contract.writeback_bot_ids);
  assert.deepEqual([...WRITEBACK_BOT_IDS], ["3390bcac-5afa-4377-a332-fe81f88bd032"], "the shared blacbook-assistant integration, exactly");
  assert.deepEqual([...EDITABLE], contract.editable_fields);
});

test("nothing the contract never writes, and nothing outside it, is writable", () => {
  for (const name of contract.never_written) assert.ok(!WRITABLE.includes(name), name);
  assert.deepEqual([...WRITABLE].sort(), [...contract.editable_fields, ...contract.owner_properties].sort());
  assert.equal(contract.notes.mode, "append-only");
  assert.equal(contract.notes.undo_removes, false);
});

test("notion.ts stays read-only: GET and database-query POST only", () => {
  const text = read(path.join(src, "lib/live/notion.ts"));
  assert.ok(!/PATCH|PUT|DELETE/.test(text));
  assert.ok(!/comments/i.test(text.replace(/\/\*[\s\S]*?\*\//g, "")), "no comment verbs");
  assert.match(text, /method: "GET" \| "POST"/);
  const posts = [...text.matchAll(/method: "POST"/g)].length;
  assert.equal(posts, [...text.matchAll(/databases\/\$\{databaseId\(\)\}\/query/g)].length, "every POST is a database query");
});

test("only notion-write.ts has write verbs, the write key or the comments endpoint", () => {
  for (const file of sources) {
    if (rel(file) === "lib/live/notion-write.ts") continue;
    const text = read(file);
    assert.ok(!/["']PATCH["']|["']PUT["']|["']DELETE["']/.test(text), `${rel(file)} has a write verb`);
    assert.ok(!/NOTION_WRITE_API_KEY/.test(text.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, "")) || rel(file) === "lib/live/access.ts", `${rel(file)} touches the write key`);
    assert.ok(!/v1\/comments|["']comments["']/.test(text), `${rel(file)} talks to comments`);
  }
});

test("only the two owner routes can start a decision or an undo, and only the service imports the write module", () => {
  const callers = (needle: RegExp) => sources.filter((file) => needle.test(read(file))).map(rel).sort();
  assert.deepEqual(callers(/\bapplyDecision\b/).filter((f) => f !== "lib/live/writeback.ts"), ["app/api/review/decision/route.ts"]);
  assert.deepEqual(callers(/\bapplyUndo\b/).filter((f) => f !== "lib/live/writeback.ts"), ["app/api/review/undo/route.ts"]);
  assert.deepEqual(callers(/from "\.\/notion-write"|live\/notion-write/), ["lib/live/writeback-service.ts"]);
  assert.deepEqual(callers(/\bplanDecision\b|\bpropertiesFor\b/).filter((f) => f !== "lib/live/writeback.ts"), []);
  for (const route of ["app/api/review/decision/route.ts", "app/api/review/undo/route.ts", "app/api/review/mode/route.ts"]) {
    const text = read(path.join(src, route));
    assert.match(text, /requireReviewer\(request\.headers\)/);
    assert.ok(text.indexOf("requireReviewer") < text.indexOf("resolveWriteback("), "auth before anything else");
  }
});

test("Verified is only ever produced by the Approve mapping", () => {
  const writers = sources.filter((file) => /approve:\s*"Verified"/.test(read(file))).map(rel);
  assert.deepEqual(writers, ["lib/live/writeback-contract.ts", "lib/review-queue.ts"].filter((f) => writers.includes(f)));
  assert.ok(writers.includes("lib/live/writeback-contract.ts"));
});
