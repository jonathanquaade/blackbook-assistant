import type { NotionPage } from "./live/projection";
import type { LogComment } from "./live/decision-log";
import type { WbDeps, WbSchema } from "./live/writeback";

/**
 * A fake Notion for the writeback tests: pages with real Notion property shapes, a schema, comments,
 * a patch that decodes payloads the way Notion stores them, and fault injection. No network.
 */
export const BOT = "bot-writeback";
export const FOREIGN = "user-someone-else";
export const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const DECISION = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;

const opts = (...names: string[]) => ({ options: names.map((name) => ({ name })) });
export const SCHEMA: WbSchema = {
  properties: {
    Name: { type: "title" },
    "Entry Status": { type: "select", select: opts("New", "Enriching", "Needs Review", "Verified", "Revisit", "Rejected") },
    Type: { type: "select", select: opts("Person", "Studio", "Agency", "Foundry", "Publication") },
    Capabilities: { type: "multi_select", multi_select: opts("Brand identity", "Motion design", "Web design", "Typography") },
    Location: { type: "multi_select", multi_select: opts("UK", "US", "Germany") },
    Size: { type: "select", select: opts("1", "2–10", "11–40") },
    "Work Status": { type: "select", select: opts("Freelance", "Employed", "Studio", "Unknown") },
    Autonomy: { type: "select", select: opts("1", "2", "3", "4", "5") },
    Rating: { type: "select", select: opts("1", "2", "3", "4", "5") },
    Familiarity: { type: "select", select: opts("Don't know them", "Recommended by a friend", "Met or spoken", "Know them well") },
    "Worked Together": { type: "select", select: opts("Never", "Once", "Repeatedly") },
    "Work With?": { type: "select", select: opts("Unvetted", "Definitely", "Yes", "In a pinch", "No") },
    Website: { type: "url" },
    Instagram: { type: "url" },
    LinkedIn: { type: "url" },
    "Open Questions": { type: "rich_text" },
    "AI Notes": { type: "rich_text" },
    Notes: { type: "rich_text" },
    "Day Rate": { type: "number" },
    Email: { type: "email" },
    "Status Last Verified": { type: "date" },
  },
};

const rich = (value: string) => (value ? [{ type: "text", text: { content: value }, plain_text: value, annotations: {}, href: null }] : []);
const select = (name: string | null) => ({ type: "select", select: name ? { name } : null });
const multi = (names: string[]) => ({ type: "multi_select", multi_select: names.map((name) => ({ name })) });

export interface PageOptions {
  status?: string;
  rating?: string | null;
  familiarity?: string | null;
  workedTogether?: string | null;
  workWith?: string | null;
  openQuestions?: string;
  notes?: string;
  linkedin?: string | null;
  capabilities?: string[];
  verifiedOn?: string | null;
}
export function makePage(id: string, options: PageOptions = {}): NotionPage {
  const o = { status: "Needs Review", rating: null, familiarity: "Don't know them", workedTogether: "Never", workWith: "Unvetted", openQuestions: "", notes: "", linkedin: null, capabilities: ["Brand identity"], verifiedOn: null, ...options };
  return {
    id,
    last_edited_time: "2026-11-30T10:00:00.000Z",
    properties: {
      Name: { type: "title", title: [{ plain_text: `Person ${id.slice(-4)}` }] },
      "Entry Status": select(o.status),
      Type: select("Person"),
      Capabilities: multi(o.capabilities),
      Location: multi(["UK"]),
      Size: select("1"),
      "Work Status": select("Freelance"),
      Autonomy: select("3"),
      Rating: select(o.rating),
      Familiarity: select(o.familiarity),
      "Worked Together": select(o.workedTogether),
      "Work With?": select(o.workWith),
      Website: { type: "url", url: "https://example.com/" },
      Instagram: { type: "url", url: null },
      LinkedIn: { type: "url", url: o.linkedin },
      "Open Questions": { type: "rich_text", rich_text: rich(o.openQuestions) },
      "AI Notes": { type: "rich_text", rich_text: rich("Agent summary.") },
      Notes: { type: "rich_text", rich_text: rich(o.notes) },
      "Day Rate": { type: "number", number: 900 },
      Email: { type: "email", email: "private@example.com" },
      "Status Last Verified": { type: "date", date: o.verifiedOn ? { start: o.verifiedOn } : null },
    },
  };
}

type Verb = "getPage" | "patchPage" | "listComments" | "createComment";
export interface Fault {
  verb: Verb;
  /** Error to throw. With applyAnyway the PATCH lands first (a timeout after the write). */
  status?: number;
  applyAnyway?: boolean;
  times?: number;
}

export function createFakeNotion(pages: NotionPage[]) {
  const store = new Map(pages.map((page) => [page.id, structuredClone(page)]));
  const comments = new Map<string, LogComment[]>();
  const calls: { verb: Verb; id: string }[] = [];
  const faults: Fault[] = [];
  let seq = 0;
  let clock = Date.parse("2026-12-01T10:00:00.000Z");
  const author = { id: BOT };

  const faultFor = (verb: Verb) => {
    const fault = faults.find((item) => item.verb === verb && (item.times ?? 1) > 0);
    if (fault) fault.times = (fault.times ?? 1) - 1;
    return fault;
  };
  const boom = (fault: Fault) => Object.assign(new Error("injected"), { status: fault.status ?? 0 });

  function decode(type: string, payload: Record<string, unknown>) {
    if (type === "select") return { type, select: payload.select };
    if (type === "multi_select") return { type, multi_select: payload.multi_select };
    if (type === "url") return { type, url: payload.url };
    if (type === "date") return { type, date: payload.date };
    if (type === "rich_text") {
      const items = (payload.rich_text as { type: string; text: { content: string }; annotations?: unknown }[]).map((item) => ({ ...item, plain_text: item.text?.content ?? "" }));
      return { type, rich_text: items };
    }
    throw new Error(`fake: cannot decode ${type}`);
  }

  const notion: WbDeps["notion"] = {
    async getPage(id) {
      calls.push({ verb: "getPage", id });
      const fault = faultFor("getPage");
      if (fault) throw boom(fault);
      const page = store.get(id);
      if (!page) throw Object.assign(new Error("missing"), { status: 404 });
      return structuredClone(page);
    },
    async patchPage(id, properties) {
      calls.push({ verb: "patchPage", id });
      const fault = faultFor("patchPage");
      const apply = () => {
        const page = store.get(id)!;
        for (const [name, payload] of Object.entries(properties)) {
          const type = SCHEMA.properties[name]?.type;
          if (!type) throw Object.assign(new Error("unknown property"), { status: 400 });
          page.properties[name] = decode(type, payload as Record<string, unknown>) as never;
        }
        page.last_edited_time = new Date(clock++).toISOString();
      };
      if (fault) {
        if (fault.applyAnyway) apply();
        throw boom(fault);
      }
      apply();
      return {};
    },
    async listComments(id) {
      calls.push({ verb: "listComments", id });
      const fault = faultFor("listComments");
      if (fault) throw boom(fault);
      return structuredClone(comments.get(id) ?? []);
    },
    async createComment(id, richText) {
      calls.push({ verb: "createComment", id });
      const fault = faultFor("createComment");
      if (fault) throw boom(fault);
      const items = (richText as { text: { content: string } }[]).map((item) => ({ ...item, plain_text: item.text.content }));
      comments.set(id, [...(comments.get(id) ?? []), { id: `c${seq++}`, created_by: author, rich_text: items }]);
      return {};
    },
  };

  const invalidated: string[] = [];
  const deps: WbDeps & { invalidated: string[] } = {
    notion,
    schema: async () => SCHEMA,
    botId: async () => BOT,
    now: () => new Date(clock),
    invalidated,
    invalidate: (id) => void invalidated.push(id),
  };

  return {
    deps,
    pages: () => [...store.values()].map((page) => structuredClone(page)),
    page: (id: string) => structuredClone(store.get(id)!),
    comments: (id: string) => comments.get(id) ?? [],
    /** A comment written by someone else (forged log). */
    forge(id: string, raw: string, by = FOREIGN) {
      comments.set(id, [...(comments.get(id) ?? []), { id: `f${seq++}`, created_by: { id: by }, rich_text: [{ plain_text: raw }] }]);
    },
    calls,
    writes: () => calls.filter((call) => call.verb === "patchPage" || call.verb === "createComment"),
    fail: (fault: Fault) => faults.push({ times: 1, ...fault }),
    setClock: (iso: string) => {
      clock = Date.parse(iso);
    },
    /** Hand edit in Notion (someone else changes the page). */
    edit(id: string, name: string, value: Record<string, unknown>) {
      store.get(id)!.properties[name] = value as never;
    },
  };
}
