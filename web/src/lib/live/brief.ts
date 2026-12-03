import { interpretBrief } from "../search";

/**
 * Location parsing. A location FILTERS only when the brief clearly restricts it ("in Paris",
 * "based in the UK", "near Berlin", "Paris-based", and further places in the same list). Any other
 * mention ("for a US client", "London-style", "working with a Tokyo brand") is a ranking BOOST.
 * A place that is part of a proper name ("Paris Review", "Porto Rocha") is neither.
 *
 * Aliases come from the index's own Location values (UK, US, UAE and full country names) plus the
 * small tables below. A bare location with nothing else to search for is treated as a filter.
 * Filtering wrongly empties the list and boosting wrongly only reorders it, so every doubtful case
 * resolves to boost.
 */

/** The cleaned Location options in Notion. The index's own values are added on top at request time. */
export const KNOWN_LOCATIONS = [
  "UK", "US", "UAE", "Argentina", "Armenia", "Australia", "Austria", "Belgium", "Bosnia and Herzegovina",
  "Brazil", "Canada", "China", "Colombia", "Costa Rica", "Czech Republic", "Denmark", "Estonia", "Finland",
  "France", "Germany", "Ghana", "Greece", "Hong Kong", "Hungary", "Iceland", "India", "Ireland", "Israel",
  "Italy", "Japan", "Kenya", "Malaysia", "Mexico", "Netherlands", "New Zealand", "Nigeria", "Norway",
  "Pakistan", "Poland", "Portugal", "Qatar", "Russia", "Singapore", "Slovakia", "Slovenia", "South Africa",
  "South Korea", "Spain", "Sweden", "Switzerland", "Taiwan", "Uganda", "Ukraine", "Uruguay", "Vietnam",
];

/** Names that mean the same place, so "UK" in the index meets "United Kingdom" in a brief. */
const SAME_PLACE = [
  ["UK", "United Kingdom", "GB", "Great Britain", "Britain"],
  ["US", "USA", "United States", "United States of America"],
  ["UAE", "United Arab Emirates"],
].map((group) => group.map((name) => ({ name, key: name.toLowerCase() })));
const groupOf = (value: string) => SAME_PLACE.find((group) => group.some((item) => item.key === fold(value)));
const fold = (value: string) => value.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, " ").trim();
const placeKey = (value: string) => groupOf(value)?.[0].key ?? fold(value);
export const samePlace = (a: string, b: string) => placeKey(a) === placeKey(b);
/** Every spelling worth matching for a location value (used by the SQL filter). */
export const placeVariants = (value: string) => [value, ...(groupOf(value)?.map((item) => item.name) ?? [])];

/** Cities and nationalities to a country. Small on purpose; the countries come from the index. */
const PLACE_ALIASES: Record<string, string> = {
  london: "UK", manchester: "UK", edinburgh: "UK", glasgow: "UK", bristol: "UK", brighton: "UK", leeds: "UK",
  liverpool: "UK", england: "UK", scotland: "UK", wales: "UK", "northern ireland": "UK", british: "UK",
  scottish: "UK", welsh: "UK", britain: "UK", "great britain": "UK", gb: "UK", "united kingdom": "UK",
  "new york": "US", nyc: "US", brooklyn: "US", "los angeles": "US", la: "US", "san francisco": "US",
  chicago: "US", seattle: "US", austin: "US", usa: "US", america: "US", american: "US", "united states": "US",
  paris: "France", lyon: "France", marseille: "France", french: "France",
  berlin: "Germany", hamburg: "Germany", munich: "Germany", cologne: "Germany", german: "Germany",
  madrid: "Spain", barcelona: "Spain", valencia: "Spain", spanish: "Spain",
  lisbon: "Portugal", porto: "Portugal", portuguese: "Portugal",
  amsterdam: "Netherlands", rotterdam: "Netherlands", dutch: "Netherlands", holland: "Netherlands",
  vienna: "Austria", austrian: "Austria", warsaw: "Poland", polish: "Poland",
  seoul: "South Korea", korea: "South Korea", korean: "South Korea",
  moscow: "Russia", russian: "Russia", tokyo: "Japan", osaka: "Japan", kyoto: "Japan", japanese: "Japan",
  dubai: "UAE", "abu dhabi": "UAE", "united arab emirates": "UAE",
  zurich: "Switzerland", geneva: "Switzerland", basel: "Switzerland", swiss: "Switzerland",
  stockholm: "Sweden", swedish: "Sweden", copenhagen: "Denmark", danish: "Denmark",
  oslo: "Norway", norwegian: "Norway", helsinki: "Finland", finnish: "Finland",
  milan: "Italy", rome: "Italy", italian: "Italy", prague: "Czech Republic", czech: "Czech Republic",
  czechia: "Czech Republic", brussels: "Belgium", belgian: "Belgium", dublin: "Ireland", irish: "Ireland",
  sydney: "Australia", melbourne: "Australia", australian: "Australia", toronto: "Canada", montreal: "Canada",
  vancouver: "Canada", canadian: "Canada", auckland: "New Zealand", mumbai: "India", delhi: "India", indian: "India",
  shanghai: "China", beijing: "China", chinese: "China", "mexico city": "Mexico", mexican: "Mexico",
  "sao paulo": "Brazil", brazilian: "Brazil", "buenos aires": "Argentina", "cape town": "South Africa",
  ny: "US", sf: "US", "new york city": "US", texas: "US", "austin texas": "US", california: "US",
  lagos: "Nigeria", nairobi: "Kenya", "tel aviv": "Israel", israeli: "Israel", greek: "Greece", athens: "Greece",
};

/** Words after a place that leave it standing alone, so the place is a restriction when introduced as one. */
const FUNCTION_WORDS = new Set(
  ("and or but for with without who whom whose that which to on at by from in of as so if when while only " +
    "exclusively please preferably ideally available working specializing specialising is are can should " +
    "ideal needed required must also too then than who's i we").split(" "),
);
const TRIGGERS = new Set(["in", "from", "near", "around", "across", "within", "throughout"]);
/** Regions the index cannot express (it only has countries): consumed from the search terms, never filtered or boosted. */
const REGIONS = new Set(["europe", "eu", "european union"]);
/** Words that negate the place right after them ("not in London", "anywhere but US", "other than Spain"). */
const NEGATORS = new Set(["not", "except", "but", "outside", "excluding", "avoid", "avoiding", "nobody"]);
/** Soft words: the place is a wish, not a requirement, so it only boosts ("preferably in X", "X, ideally", "open to remote"). */
const SOFT_WORDS =
  "preferably|ideally(?:\\s+based)?|ideal|prefer(?:red)?|would\\s+be\\s+(?:great|nice|ideal|good|a\\s+plus)|(?:a\\s+)?bonus|nice\\s+to\\s+have|if\\s+possible|a\\s+plus|open\\s+to\\s+(?:remote(?:ly)?|relocat\\w*|moving|travel\\w*)";
const SOFT_BEFORE = new RegExp("\\b(?:" + SOFT_WORDS + ")\\b");
const SOFT_AFTER = new RegExp("^[\\s,;(\\-]*(?:is\\s+|are\\s+)?(?:" + SOFT_WORDS + ")\\b");
/** Words that may sit between a negator or a history verb and its place. */
const BRIDGES = new Set(["in", "from", "near", "around", "within", "across", "at", "of", "the", "based", "located", "to", "than", "other", "any", "anywhere", "only"]);
/** "has worked in X", "moved from X": where someone has been, not where they must be. */
const HISTORY = new Set(["worked", "lived", "studied", "moved", "relocated", "grew", "born", "raised", "trained", "emigrated"]);
/** "X or remote": the brief does not restrict the place. */
const WIDENERS = new Set(["remote", "remotely", "abroad", "anywhere", "elsewhere", "overseas", "worldwide", "globally"]);
const PLACE_SUFFIX = new Set(["city", "state", "county"]);
/** Written as ordinary words unless the brief shouts or capitalises them. */
const UPPER_ONLY = new Set(["us", "la"]);
/** "for a ... client(s)/market/time zone/hours" after a place says why it is mentioned, not where to look. */
const MARKET_PURPOSE = /^(?:(?:only|exclusively)\s+)?(?:(?:working|business)\s+hours|time\s*-?zones?)\b|^(?:(?:only|exclusively)\s+)?for\s+(?:(?:a|an|the|some|our|their)\s+)?(?:(?:prior|previous|past|relevant|local|existing|better|more|normal|standard)\s+)*(?:client\s+(?:experience|references?)|clients?|markets?|(?:business|working)\s+hours|time\s*-?zones?(?:\s+(?:overlap|coverage|alignment|compatibility))?)(?=\s*(?:$|[,.])|\s+(?:with|from|during|preferred|required|if|when|unless)\b)/;

interface Token {
  text: string;
  low: string;
  start: number;
  end: number;
  /** Joined to the previous word by a hyphen with no spaces. */
  hyphen: boolean;
  /** A comma, semicolon, dash or bracket sits between the previous word and this one. */
  break: boolean;
}

function tokenize(query: string): Token[] {
  const out: Token[] = [];
  let previousEnd = -1;
  for (const match of query.matchAll(/[\p{L}\p{N}]+(?:['\u2019][\p{L}\p{N}]+)?/gu)) {
    const gap = previousEnd < 0 ? "" : query.slice(previousEnd, match.index);
    out.push({
      text: match[0],
      low: fold(match[0]),
      start: match.index,
      end: match.index + match[0].length,
      hyphen: /^[-\u2010\u2011]$/.test(gap),
      break: /[,;()\u2013\u2014]|\s-\s|[.!?]/.test(gap),
    });
    previousEnd = match.index + match[0].length;
  }
  return out;
}

type Kind = "filter" | "boost" | "none";
export type LocationMention = {
  place: string;
  kind: Kind;
  words: string[];
  start: number;
  end: number;
  /** A negated place or a region: kind is "none", but its words still leave the search terms. */
  consumed?: boolean;
  /** Boosted because the brief leaves the place open (history, a move, "or remote"); never promoted to a filter. */
  open?: boolean;
  /** Filler words that belonged to the location phrase ("from", "or remote", "client"). */
  strip?: string[];
};

function aliasTable(vocabulary: string[]) {
  const table = new Map<string, string>();
  for (const value of vocabulary) table.set(fold(value), value);
  const resolve = (name: string) => vocabulary.find((value) => samePlace(value, name)) ?? name;
  for (const [alias, name] of Object.entries(PLACE_ALIASES)) table.set(alias, resolve(name));
  for (const value of vocabulary) {
    for (const item of groupOf(value) ?? []) table.set(item.key, value);
  }
  return table;
}

/** The location values present in the index, plus the known options. */
export function locationVocabulary(entries: { locations: string[] }[] = []) {
  return [...new Set([...KNOWN_LOCATIONS, ...entries.flatMap((entry) => entry.locations)])];
}

/** Finds every place in the brief and decides whether it filters, boosts or is just part of a name. */
export function findLocations(query: string, vocabulary: string[] = KNOWN_LOCATIONS): LocationMention[] {
  const table = aliasTable(vocabulary);
  const tokens = tokenize(query);
  const hasLower = /\p{Ll}/u.test(query);
  const titleCase = tokens.length > 2 && tokens.every((token) => /^\p{Lu}/u.test(token.text) || fold(token.text).length <= 3);
  const mentionAt = (i: number, triggered: boolean) => {
    for (let length = Math.min(3, tokens.length - i); length >= 1; length--) {
      const slice = tokens.slice(i, i + length);
      if (slice.some((token, k) => k > 0 && (token.break || token.hyphen))) continue;
      const alias = slice.map((token) => token.low).join(" ");
      const region = REGIONS.has(alias);
      const place = region ? "Europe" : table.get(alias);
      if (!place) continue;
      const shouted = slice[0].text === slice[0].text.toUpperCase();
      if (UPPER_ONLY.has(alias)) {
        if (!shouted) continue;
        if (!hasLower && tokens.length > 1) continue;
      } else if (alias === "gb" || alias === "uk") {
        if (!shouted && !/^\p{Lu}/u.test(slice[0].text) && !triggered) continue;
      } else if (alias.length <= 2 && !shouted && !triggered) continue;
      let size = length;
      const suffix = tokens[i + size];
      if (!region && suffix && !suffix.break && !suffix.hyphen && PLACE_SUFFIX.has(suffix.low)) size++;
      return { place, length: size, alias, region };
    }
    return null;
  };
  const prevWord = (i: number) => {
    let k = i - 1;
    if (k >= 0 && tokens[k].low === "the" && !tokens[i].break) k--;
    return k >= 0 && !tokens[i].break ? tokens[k] : null;
  };
  /** Whether the place at tokens[i..j) can be a restriction: what follows is not a noun it modifies. */
  const standsAlone = (i: number, j: number): Kind | "ok" => {
    const next = tokens[j];
    if (!next || next.break) return "ok";
    if (next.hyphen) {
      if (next.low === "based" || next.low === "located") return "filter";
      return /^\p{Lu}/u.test(next.text) && !titleCase ? "none" : "boost";
    }
    if (next.low === "based" || next.low === "located") return "filter";
    if (next.low === "style" || next.low === "inspired" || next.low === "esque") return "boost";
    if (/^(?:only|exclusively)$/.test(next.low)) {
      const after = tokens[j + 1];
      if (!after || after.break) return "ok";
      if (MARKET_PURPOSE.test(query.slice(next.start).toLowerCase())) return "boost";
      if (FUNCTION_WORDS.has(after.low) || table.has(after.low)) return "ok";
      return "boost";
    }
    if (MARKET_PURPOSE.test(query.slice(next.start).toLowerCase())) return "boost";
    if (next.low === "for" && tokens[j + 1]?.hyphen) return "boost";
    if (table.has(next.low) || FUNCTION_WORDS.has(next.low) || next.low === "the") return "ok";
    if (/^\p{Lu}/u.test(next.text) && hasLower && !titleCase && /^\p{Lu}/u.test(tokens[i].text)) return "none";
    return "boost";
  };

  /** Reads back from a place over bridge words: a negator ("not in"), or a history verb ("has worked in"). */
  const lookBack = (i: number) => {
    const words: string[] = [];
    let mode: "neg" | "history" | "soft" | null = null;
    for (let k = i - 1, steps = 0; k >= 0 && steps < 4 && !tokens[k + 1].break; k--, steps++) {
      const word = tokens[k].low;
      if (NEGATORS.has(word)) {
        mode = "neg";
        words.push(word);
        if (word === "but" && /^(?:anyone|everyone|anybody|everybody|anywhere)$/.test(tokens[k - 1]?.low ?? "")) words.push(tokens[k - 1].low);
        break;
      }
      if (word === "one" && tokens[k - 1]?.low === "no") {
        mode = "neg";
        words.push("no", "one");
        break;
      }
      // "remote or (in) X": the brief already leaves the place open.
      if (word === "or" && WIDENERS.has(tokens[k - 1]?.low ?? "")) {
        mode = "soft";
        words.push("or", tokens[k - 1].low);
        break;
      }
      if (word === "than" && tokens[k - 1]?.low === "other") {
        mode = "neg";
        words.push("other", "than");
        break;
      }
      if (HISTORY.has(word) || (word === "up" && tokens[k - 1]?.low === "grew")) {
        mode = "history";
        break;
      }
      if (!BRIDGES.has(word)) break;
    }
    if (!mode) {
      // "preferably in X", "ideally based in X", "bonus if in X": a soft word earlier in the same clause.
      let s = i;
      while (s > 0 && !tokens[s].break) s--;
      const match = SOFT_BEFORE.exec(query.slice(tokens[s].start, tokens[i].start).toLowerCase());
      if (match) return { mode: "soft" as const, words: match[0].split(/\s+/) };
    }
    return { mode, words };
  };

  const found: (LocationMention & { group: number; endToken: number })[] = [];
  /** The last place of a list and how the list was introduced; a coordinated place right after shares it. */
  let list = { end: -1, mode: "filter" as "filter" | "neg" | "history" | "soft" | "boost", group: 0 };
  let groups = 0;
  let moveTarget = -1;
  const joiners = new Set(["and", "or", "the", "only", "exclusively"]);
  const continuesList = (i: number) => {
    if (list.end < 0 || i < list.end) return false;
    const between = tokens.slice(list.end, i);
    const closed = between.some((token) => token.low === "only" || token.low === "exclusively");
    if (closed && !between.some((token) => token.low === "and" || token.low === "or")) return false;
    const separated = tokens[list.end]?.break || between.some((token) => token.low === "and" || token.low === "or") || tokens[i].break;
    return separated && between.every((token) => joiners.has(token.low) || token.break) && i - list.end <= 3;
  };
  for (let i = 0; i < tokens.length; ) {
    const prev = prevWord(i);
    const continued = continuesList(i);
    const back = lookBack(i);
    const triggered = Boolean(prev && TRIGGERS.has(prev.low)) || continued;
    const hit = mentionAt(i, triggered || back.mode !== null);
    if (!hit) {
      i++;
      continue;
    }
    const j = i + hit.length;
    const base = { place: hit.place, words: tokens.slice(i, j).map((token) => token.low), start: tokens[i].start, end: tokens[j - 1].end, endToken: j };
    const mode = back.mode ?? (continued && (list.mode === "neg" || list.mode === "history" || list.mode === "soft") ? list.mode : null);
    if (hit.region || mode === "neg") {
      found.push({ ...base, kind: "none", consumed: true, strip: back.words, group: -1 });
      list = hit.region ? { end: -1, mode: "filter", group: 0 } : { end: j, mode: "neg", group: 0 };
      i = j;
      continue;
    }
    const verdict = standsAlone(i, j);
    const strip: string[] = [];
    let kind: Kind = verdict === "ok" ? (triggered ? "filter" : "boost") : verdict;
    let open = i === moveTarget;
    if (open && kind === "filter") kind = "boost";
    if (kind === "filter" && mode !== null) {
      kind = "boost";
      open = true;
      if (mode === "soft") strip.push(...back.words);
    }
    // "from X to Y" is a move, not a restriction.
    if (kind === "filter" && prev?.low === "from" && tokens[j]?.low === "to" && tokens[j + 1] && mentionAt(j + 1, false)) {
      kind = "boost";
      open = true;
      moveTarget = j + 1;
      strip.push("to");
    }
    if (kind !== "none" && prev && TRIGGERS.has(prev.low)) strip.push(prev.low);
    // "for a US client": the noun that said why the place was mentioned goes with it.
    if (kind === "boost" && tokens[j] && /^(?:clients?|markets?)$/.test(tokens[j].low) && (!tokens[j + 1] || tokens[j + 1].break)) {
      strip.push(tokens[j].low);
      open = true;
    }
    if (kind === "filter" && !continued) groups++;
    const group = kind === "filter" ? (continued && list.mode === "filter" ? list.group : groups) : -1;
    found.push({ ...base, kind, strip, group, ...(open ? { open } : {}) });
    list = kind === "filter" ? { end: j, mode: "filter", group } : mode === "history" || mode === "soft" ? { end: j, mode, group: 0 } : { end: -1, mode: "filter", group: 0 };
    i = j;
  }
  // "Berlin or remote", "the UK or abroad": the brief leaves the place open, so it only boosts.
  const lastOfGroup = new Map<number, (typeof found)[number]>();
  for (const mention of found) if (mention.group > 0) lastOfGroup.set(mention.group, mention);
  for (const last of lastOfGroup.values()) {
    let t = last.endToken;
    if (tokens[t]?.break && tokens[t + 1]?.low === "or") t++;
    const soft = SOFT_AFTER.exec(query.slice(last.end, last.end + 60).toLowerCase());
    if (soft) {
      for (const mention of found)
        if (mention.group === last.group) {
          mention.kind = "boost";
          mention.open = true;
        }
      last.strip = [...(last.strip ?? []), ...soft[0].split(/[^a-z]+/).filter(Boolean)];
      continue;
    }
    const widener = tokens[t]?.low === "or" ? tokens[t + 1]?.low : undefined;
    if (!widener || !WIDENERS.has(widener)) continue;
    for (const mention of found)
      if (mention.group === last.group) {
        mention.kind = "boost";
        mention.open = true;
      }
    last.strip = [...(last.strip ?? []), "or", widener, ...(tokens[t + 2]?.low === "else" ? ["else"] : [])];
  }
  return found.map((mention) => {
    const { group, endToken, ...rest } = mention;
    void group;
    void endToken;
    return rest;
  });
}

export interface LiveBrief {
  freelance: boolean;
  types: string[];
  /** Restrictions: only entries in one of these places are returned. */
  locations: string[];
  /** Mentioned places that only rank entries higher. */
  boostLocations: string[];
  terms: string[];
}

/** Parses once per request. `vocabulary` is the index's own location values (see locationVocabulary). */
export function parseLiveBrief(query: string, muted: string[] = [], vocabulary: string[] = KNOWN_LOCATIONS): LiveBrief {
  const intent = interpretBrief(query);
  const all = findLocations(query, vocabulary);
  const mentions = all.filter((mention) => mention.kind !== "none");
  const words = new Set(
    all.filter((mention) => mention.kind !== "none" || mention.consumed).flatMap((mention) => [...mention.words, ...(mention.strip ?? [])].flatMap((word) => word.split(" "))),
  );
  // "based in X" and "X-based": the filler word goes with the place.
  if (mentions.length) ["based", "located"].forEach((word) => words.add(word));
  let filters = [...new Set(mentions.filter((mention) => mention.kind === "filter").map((mention) => mention.place))];
  const boostOf = (open: boolean) => [...new Set(mentions.filter((mention) => mention.kind === "boost" && Boolean(mention.open) === open).map((mention) => mention.place))].filter((place) => !filters.includes(place));
  let boosts = boostOf(false);
  const openBoosts = boostOf(true).filter((place) => !boosts.includes(place));
  const terms = intent.terms.filter((term) => !words.has(term) && !muted.includes(term));
  // A brief that is only a place ("Japan", "Freelance Tokyo") is asking for that place.
  if (!terms.length && !filters.length) {
    filters = boosts;
    boosts = [];
  }
  boosts = [...boosts, ...openBoosts];
  return {
    freelance: intent.freelance && !muted.includes("freelance"),
    types: intent.types.filter((type) => !muted.includes(`type:${type}`)),
    locations: filters.filter((place) => !muted.includes("location:" + place)),
    boostLocations: boosts.filter((place) => !muted.includes("prefer:" + place)),
    terms,
  };
}

/** Postgres to_tsquery input: OR of prefix matches, restricted to safe characters. */
export function toTsQuery(terms: string[]) {
  const safe = [
    ...new Set(
      terms
        .map((term) => term.normalize("NFKD").replace(/[^a-z0-9]/gi, "").toLowerCase())
        .filter((term) => term.length > 1),
    ),
  ];
  return safe.length ? safe.map((term) => `${term}:*`).join(" | ") : null;
}

/** Reciprocal-rank fusion over ranked id lists. */
export function reciprocalRankFusion(lists: string[][], k = 60) {
  const scores = new Map<string, number>();
  for (const list of lists)
    list.forEach((id, rank) =>
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1)),
    );
  return scores;
}
