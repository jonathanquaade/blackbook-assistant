import assert from "node:assert/strict";
import test from "node:test";
import { addCollection, membersOf, parseCollections, removeCollection, toggleMember } from "./collections";

test("collections: add, toggle, remove, and All is the whole shortlist", () => {
  let list = addCollection([], "Type people", "c1");
  list = addCollection(list, "type PEOPLE", "c2");
  assert.equal(list.length, 1, "duplicate names are ignored");
  assert.equal(addCollection(list, "  ", "c3").length, 1, "empty names are ignored");
  list = toggleMember(list, "c1", "a");
  list = toggleMember(list, "c1", "b");
  assert.deepEqual(membersOf(list, "c1", ["a", "b", "c"]), ["a", "b"]);
  assert.deepEqual(membersOf(list, "all", ["a", "b", "c"]), ["a", "b", "c"]);
  assert.deepEqual(membersOf(list, "c1", ["b"]), ["b"], "someone no longer shortlisted drops out");
  list = toggleMember(list, "c1", "a");
  assert.deepEqual(list[0].ids, ["b"]);
  assert.deepEqual(removeCollection(list, "c1"), []);
});

test("collections: corrupt storage parses to an empty list", () => {
  assert.deepEqual(parseCollections("{not json"), []);
  assert.deepEqual(parseCollections('[{"id":1}]'), []);
  assert.deepEqual(parseCollections(null), []);
});
