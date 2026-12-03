import assert from "node:assert/strict";
import test from "node:test";
import { locationVocabulary, parseLiveBrief, placeVariants, samePlace } from "./live/brief";
import { searchEntries, type BundledEntry } from "./live/memory-search";

type Row = [phrase: string, kind: "filter" | "boost" | "none", countries: string[]];

/** Country names are the index's own Location values (UK, US, UAE, full names otherwise). */
const PHRASES: Row[] = [
  // Clear restrictions filter.
  ["Type designers in Paris", "filter", ["France"]],
  ["Packaging designer from the UK", "filter", ["UK"]],
  ["Illustrator based in Japan", "filter", ["Japan"]],
  ["Designers near Berlin", "filter", ["Germany"]],
  ["Paris-based motion designer", "filter", ["France"]],
  ["Berlin based type foundry", "filter", ["Germany"]],
  ["Freelance designers in the US", "filter", ["US"]],
  ["Photographer in New York", "filter", ["US"]],
  ["Studio in Amsterdam for a packaging project", "filter", ["Netherlands"]],
  ["Art director located in Lisbon", "filter", ["Portugal"]],
  ["Designers in Sweden who do identity work", "filter", ["Sweden"]],
  ["Web developers across Australia", "filter", ["Australia"]],
  ["designers in the uk", "filter", ["UK"]],
  ["Identity designers around Seoul", "filter", ["South Korea"]],
  ["Designers in UK-based studios", "filter", ["UK"]],
  ["Packaging designers in Dubai", "filter", ["UAE"]],
  ["Illustrators from United Kingdom", "filter", ["UK"]],
  // Coordinated lists share the restriction.
  ["Art director in Paris or London", "filter", ["France", "UK"]],
  ["Designers in the UK, US, and Germany", "filter", ["UK", "US", "Germany"]],
  ["Designers in Berlin, the UK with packaging experience", "filter", ["Germany", "UK"]],
  ["Packaging designers in the UK or US only, remote is fine", "filter", ["UK", "US"]],
  // A bare place is a restriction.
  ["Japan", "filter", ["Japan"]],
  ["Freelance Tokyo", "filter", ["Japan"]],
  // Mentions that do not restrict only boost.
  ["Type designer for a US client", "boost", ["US"]],
  ["designer for a US client", "boost", ["US"]],
  ["Designer for a Tokyo brand", "boost", ["Japan"]],
  ["Working with a Tokyo brand, packaging designer", "boost", ["Japan"]],
  ["London-style editorial designer", "boost", ["UK"]],
  ["Swiss-style poster designer for a cultural institution", "boost", ["Switzerland"]],
  ["London printer for a short-run luxury print job", "boost", ["UK"]],
  ["Dutch type designer", "boost", ["Netherlands"]],
  ["Packaging designer, French luxury feel", "boost", ["France"]],
  ["Berlin techno poster designer", "boost", ["Germany"]],
  ["Identity designer for the Berlin office of a US bank", "boost", ["Germany", "US"]],
  // Places inside a proper name are neither.
  ["Editorial designer for The Paris Review", "none", []],
  ["Senior ex-COLLINS or Porto Rocha level identity designer", "none", []],
  ["Identity designers from Porto-Rocha-style studios", "none", []],
  ["Work inspired by designers from Porto Rocha", "none", []],
  ["Designers who worked at New York Times Magazine", "none", []],
  // Negation drops the place.
  ["designer not in London", "none", []],
  ["strategy not in US", "none", []],
  ["illustrator except in Paris", "none", []],
  ["designer outside London", "none", []],
  ["based anywhere except London", "none", []],
  ["designers not in London or Paris", "none", []],
  ["designers in the UK but not in London", "filter", ["UK"]],
  // Widening and history never filter.
  ["designer in the UK or abroad", "boost", ["UK"]],
  ["designer in London or remote", "boost", ["UK"]],
  ["designer in Berlin or anywhere", "boost", ["Germany"]],
  ["designer who has worked in New York", "boost", ["US"]],
  ["designer who moved from London to Berlin", "boost", ["Germany", "UK"]],
  ["design from Portugal to Brazil", "boost", ["Brazil", "Portugal"]],
  ["remote type designer", "none", []],
  // Soft words turn a restriction into a wish; extended negation drops the place.
  ["art director, preferably in Stockholm", "boost", ["Sweden"]],
  ["PREFERABLY IN PARIS, TYPE DESIGNER", "boost", ["France"]],
  ["editorial designer remote or in London", "boost", ["UK"]],
  ["graphic designer in Oslo, open to remote", "boost", ["Norway"]],
  ["3D artist, no one from Canada please", "none", []],
  ["motion designer, ideally based in Lisbon", "boost", ["Portugal"]],
  ["illustrator in Madrid would be great", "boost", ["Spain"]],
  ["type designer, bonus if in Berlin", "boost", ["Germany"]],
  ["brand designer in Tokyo if possible", "boost", ["Japan"]],
  ["web designer, Copenhagen nice to have", "boost", ["Denmark"]],
  ["packaging designer in Milan, open to relocation", "boost", ["Italy"]],
  ["designer, nobody from Spain", "none", []],
  ["photographer not based in Paris", "none", []],
  ["animator, avoid Germany", "none", []],
  ["anyone but London, illustrator", "none", []],
  // Lowercase us and la are words.
  ["someone near us", "none", []],
  ["from us to you", "none", []],
  ["poster designer from la maison", "none", []],
  ["designer in la creme de la creme", "none", []],
  ["designers in LA", "filter", ["US"]],
  ["designers in the US", "filter", ["US"]],
  // Multi-word cities, abbreviations and regions.
  ["designer in New York City", "filter", ["US"]],
  ["studios in Austin Texas", "filter", ["US"]],
  ["designers in NY", "filter", ["US"]],
  ["studio in SF", "filter", ["US"]],
  ["designers in Europe", "none", []],
  ["designers in the EU", "none", []],
  // Ambiguous short words.
  ["Show us packaging designers", "none", []],
  ["Tell us who is good at type", "none", []],
];

const parse = (phrase: string) => parseLiveBrief(phrase);

test("phrase table: a location filters only when the brief clearly restricts it", () => {
  assert.ok(PHRASES.length >= 30);
  for (const [phrase, kind, countries] of PHRASES) {
    const brief = parse(phrase);
    const wanted = [...countries].sort();
    assert.deepEqual([...brief.locations].sort(), kind === "filter" ? wanted : [], `${phrase}: filter ${JSON.stringify(brief)}`);
    assert.deepEqual([...brief.boostLocations].sort(), kind === "boost" ? wanted : [], `${phrase}: boost ${JSON.stringify(brief)}`);
  }
});

test("phrase table: exact filter and boost sets", () => {
  const exact: [string, string[], string[]][] = [
    ["Art director in Paris or London", ["France", "UK"], []],
    ["Designers in Berlin, the UK with packaging experience", ["Germany", "UK"], []],
    ["Identity designers in Berlin, US client experience preferred", ["Germany"], ["US"]],
    ["Packaging designers in Berlin, US only for time-zone overlap", ["Germany"], ["US"]],
    ["Packaging designers in Berlin, US working hours required", ["Germany"], ["US"]],
    ["Designers in Berlin, UK who do packaging", ["Germany", "UK"], []],
    ["Packaging designers in the UK, and US only recently became a client market", ["UK"], ["US"]],
    ["Type designer for a US client", [], ["US"]],
    ["London-style editorial designer", [], ["UK"]],
    ["Editorial designer for The Paris Review", [], []],
    ["Japan", ["Japan"], []],
    ["Paris-based motion designer", ["France"], []],
  ];
  for (const [phrase, filter, boost] of exact) {
    const brief = parse(phrase);
    assert.deepEqual(brief.locations, filter, phrase);
    assert.deepEqual(brief.boostLocations, boost, phrase);
  }
});

test("location words leave the search terms, other words stay", () => {
  const brief = parse("Freelance type designers based in Berlin");
  assert.equal(brief.freelance, true);
  assert.ok(!brief.terms.includes("berlin") && !brief.terms.includes("based"));
  assert.ok(parse("Senior ex-COLLINS or Porto Rocha level identity designer").terms.includes("porto"));
  assert.ok(parse("Show us packaging designers").terms.includes("us"));
});

test("filler words from a location phrase do not become search terms", () => {
  for (const [phrase, absent] of [
    ["typographer from Lisbon", ["from", "lisbon"]],
    ["designer for a US client", ["client", "us"]],
    ["designer in Berlin or remote", ["remote", "or"]],
    ["designer not in London", ["not", "london"]],
    ["designer in Europe", ["europe"]],
  ] as [string, string[]][]) {
    const terms = parse(phrase).terms;
    for (const word of absent) assert.ok(!terms.includes(word), `${phrase}: ${word} in ${JSON.stringify(terms)}`);
  }
});

test("muting a place drops it from the filter or the boost", () => {
  assert.deepEqual(parseLiveBrief("Designers near Porto and GB", ["location:Portugal"]).locations, ["UK"]);
  assert.deepEqual(parseLiveBrief("Type designer for a US client", ["prefer:US"]).boostLocations, []);
});

test("aliases follow the index's own values", () => {
  const vocabulary = locationVocabulary([{ locations: ["Narnia"] }]);
  assert.deepEqual(parseLiveBrief("Designers in Narnia", [], vocabulary).locations, ["Narnia"]);
  assert.deepEqual(parseLiveBrief("Designers in the United Kingdom", [], ["United Kingdom"]).locations, ["United Kingdom"]);
  assert.ok(samePlace("UK", "United Kingdom") && samePlace("UAE", "United Arab Emirates") && !samePlace("UK", "US"));
  assert.ok(placeVariants("UK").includes("United Kingdom"));
});

const entry = (id: string, name: string, locations: string[], rating = 5, status = "Verified"): BundledEntry => ({
  id, pageIds: [id], name, type: "Person", capabilities: ["Type design"], workStatus: "Freelance", locations,
  employer: null, employerId: null, employerFallback: null, identity: [], status, rating, projects: [], vectors: [],
} as unknown as BundledEntry);

test("a filter restricts, a boost only reorders, and eligibility never changes", () => {
  const all = [
    entry("a", "Ada Type", ["Japan"]),
    entry("b", "Bea Type", ["UK"]),
    entry("c", "Cy Type", ["US"]),
    entry("d", "Dot Type", ["US"], 3),
    entry("e", "Eli Type", ["US"], 5, "Needs Review"),
    entry("f", "Fay Type", ["US"], 4, "Rejected"),
  ];
  const names = (query: string) => searchEntries(all, { query }).results.map((result) => result.name);
  assert.deepEqual(names("Type designers in the US"), ["Cy Type"]);
  const boosted = names("Type designers for a US client");
  assert.equal(boosted[0], "Cy Type");
  assert.deepEqual([...boosted].sort(), ["Ada Type", "Bea Type", "Cy Type"]);
  for (const query of ["Type designers", "Type designers for a US client", "Type designers in the US", "US"])
    for (const name of names(query)) assert.ok(!["Dot Type", "Eli Type", "Fay Type"].includes(name), `${query}: ${name}`);
  const matched = searchEntries([entry("g", "Gus Type", ["United Kingdom"])], { query: "Type designers in the UK" });
  assert.deepEqual(matched.results.map((result) => result.name), ["Gus Type"]);
});

test("the benchmark split is deterministic and uses both halves", async () => {
  const { benchmarkHalf } = await import("./live/benchmark-split");
  const ids = Array.from({ length: 20 }, (_, i) => `B${String(i + 1).padStart(2, "0")}`);
  const halves = ids.map(benchmarkHalf);
  assert.deepEqual(halves, ids.map(benchmarkHalf));
  assert.ok(halves.includes("tuning") && halves.includes("heldout"));
});
