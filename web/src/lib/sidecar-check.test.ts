import assert from "node:assert/strict";
import test from "node:test";
import { readSidecarChecked } from "./live/sidecar-check";

const quiet = () => undefined;
test("strict builds throw on an empty or unreadable sidecar", () => {
  assert.throws(() => readSidecarChecked(() => ({}), { VERCEL: "1" }, quiet), /zero entries/);
  assert.throws(() => readSidecarChecked(() => ({}), { NODE_ENV: "production" }, quiet), /zero entries/);
  assert.throws(() => readSidecarChecked(() => { throw new Error("EACCES"); }, { VERCEL: "1" }, quiet), /EACCES/);
});
test("local builds warn and continue", () => {
  const warnings: string[] = [];
  assert.deepEqual(readSidecarChecked(() => ({}), {}, (message) => warnings.push(message)), {});
  assert.equal(warnings.length, 1);
  assert.deepEqual(readSidecarChecked(() => { throw new Error("x"); }, { NODE_ENV: "development" }, (message) => warnings.push(message)), {});
  assert.equal(warnings.length, 3, "an unreadable repo warns twice (read failure, then empty)");
});
test("a populated sidecar passes in strict mode", () => {
  assert.deepEqual(readSidecarChecked(() => ({ a: 1 }), { VERCEL: "1" }, quiet), { a: 1 });
});
