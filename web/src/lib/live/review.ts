import { projectPage, type NotionPage, type NotionProperty } from "./projection";
import { sidecarFor, type SidecarEntry } from "./review-sidecar";

/**
 * Stage 2 shadow Review: Jonathan's real Needs Review entries, read-only. The client payload
 * (ReviewEntry) is an explicit allow-list. Notes is read only to rank entries and never stored in
 * it. The Needs Review query fetches whole pages, so Day Rate and Email are retrieved from Notion but
 * never serialized into ReviewEntry.
 */
export interface ReviewWorkItem {
  file: string;
  caption: string | null;
  link: string | null;
  contextShot: boolean;
}
export interface ReviewEmbed {
  caption: string | null;
  url: string;
}
export interface ReviewEntry {
  id: string;
  name: string;
  /** Null when empty in Notion: Review shows facts as they are, never a default. */
  type: string | null;
  capabilities: string[];
  countries: string[];
  size: string | null;
  workStatus: string | null;
  employer: string | null;
  employerHost: string | null;
  autonomy: string | null;
  website: string | null;
  instagram: string | null;
  linkedin: string | null;
  aiNotes: string;
  openQuestions: string;
  source: string;
  rating: string | null;
  familiarity: string | null;
  workedTogether: string | null;
  workWith: string | null;
  /** The reviewer's verdict word from state/review-feedback, or null when there is no report. */
  reviewerVerdict: string | null;
  /** Fields the agent flagged unsure or below 0.9 confidence, with its reason. */
  unsure: { field: string; reason: string | null; confidence: number | null }[];
  lastEdited: string;
  /**
   * Server clock (ms) taken before the page was read live from Notion and found in Needs Review. Absent when the entry
   * is only listed from the cached queue. A decision saved earlier than this has been left and re-entered.
   */
  confirmedAt?: number;
  items: ReviewWorkItem[];
  embeds: ReviewEmbed[];
}

const prop = (page: NotionPage, name: string): NotionProperty | undefined => page.properties[name];
const text = (property?: NotionProperty) => {
  const items = property?.[property.type];
  return Array.isArray(items) ? items.map((item: { plain_text?: string }) => item.plain_text ?? "").join("").trim() : "";
};
const select = (property?: NotionProperty) => (property?.[property.type] as { name?: string } | null | undefined)?.name ?? null;
const multi = (property?: NotionProperty) => {
  const value = property?.[property.type];
  return Array.isArray(value) ? value.map((item: { name: string }) => item.name) : [];
};
const url = (property?: NotionProperty) => {
  const value = property?.url;
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim().startsWith("http") ? value.trim() : `https://${value.trim()}`);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
};
/** The stored string, exactly, whatever it is (never null when Notion has text). Whether it may become a link is decided at render time (linkHref). */
const rawUrl = (property?: NotionProperty) => (typeof property?.url === "string" && property.url.trim() ? property.url : null);
const host = (value: string | null) => {
  try {
    return value ? new URL(value).hostname.replace(/^www\./, "") : null;
  } catch {
    return null;
  }
};
const worksAt = (page: NotionPage) => {
  const value = prop(page, "Works At")?.relation;
  return Array.isArray(value) ? value.map((item: { id: string }) => item.id) : [];
};

export const isNeedsReview = (page: NotionPage) =>
  !(page.in_trash || page.archived || page.is_archived) && select(prop(page, "Entry Status")) === "Needs Review";

export interface RankedEntry {
  entry: ReviewEntry;
  /** Server-side only. Never serialised. */
  hasNotes: boolean;
  /** Images for ordering: the larger of the page's files and the non-rejected manifest files. */
  imageCount: number;
}

export function projectReviewEntry(
  page: NotionPage,
  sidecar: SidecarEntry,
  employerNames: Record<string, string> = {},
): RankedEntry {
  const base = projectPage(page, sidecar.manifest, employerNames);
  const employerId = worksAt(page).find((id) => employerNames[id]);
  const items: ReviewWorkItem[] = base.projects.flatMap((project) =>
    project.images.map((image) => ({ file: image.file, caption: project.caption, link: project.link, contextShot: project.contextShot })),
  );
  const embeds: ReviewEmbed[] = base.projects.flatMap((project) => project.media.map((media) => ({ caption: project.caption, url: media })));
  const linkUrl = url(prop(page, "Works At Link"));
  const entry: ReviewEntry = {
    id: page.id,
    name: base.name,
    type: select(prop(page, "Type")),
    capabilities: base.capabilities,
    countries: multi(prop(page, "Country") ?? prop(page, "Location")),
    size: select(prop(page, "Size")),
    workStatus: select(prop(page, "Work Status")),
    employer: employerId ? employerNames[employerId] : null,
    employerHost: host(linkUrl),
    autonomy: select(prop(page, "Autonomy")),
    website: rawUrl(prop(page, "Website")),
    instagram: rawUrl(prop(page, "Instagram")),
    linkedin: rawUrl(prop(page, "LinkedIn")),
    aiNotes: text(prop(page, "AI Notes")),
    openQuestions: text(prop(page, "Open Questions")),
    source: text(prop(page, "Source")),
    rating: select(prop(page, "Rating")),
    familiarity: select(prop(page, "Familiarity")),
    workedTogether: select(prop(page, "Worked Together")),
    workWith: select(prop(page, "Work With?")),
    reviewerVerdict: sidecar.verdict,
    unsure: sidecar.unsure ?? [],
    lastEdited: page.last_edited_time,
    items,
    embeds,
  };
  const manifestFiles = new Set(sidecar.manifest.filter((item) => item.file && !item.rejected).map((item) => item.file));
  return { entry, hasNotes: text(prop(page, "Notes")).length > 0, imageCount: Math.max(items.length, manifestFiles.size) };
}

/** Decision value first: Notes written, reviewer pass, most images, newest edit. */
export function orderReview(entries: RankedEntry[]) {
  const imageCount = (item: RankedEntry) => item.imageCount;
  return [...entries].sort(
    (a, b) =>
      Number(b.hasNotes) - Number(a.hasNotes) ||
      Number(b.entry.reviewerVerdict === "pass") - Number(a.entry.reviewerVerdict === "pass") ||
      imageCount(b) - imageCount(a) ||
      b.entry.lastEdited.localeCompare(a.entry.lastEdited) ||
      a.entry.id.localeCompare(b.entry.id),
  );
}

export interface ReviewSnapshot {
  at: number;
  /** Ordered, light entries (no work images yet; those are filled in per served page). */
  entries: ReviewEntry[];
  ids: Set<string>;
  employerIds: Map<string, string>;
}

export interface ReviewDeps {
  /** The Needs Review query, without Images, Day Rate or Email. */
  load: () => Promise<NotionPage[]>;
  /** One full page, for its Images and a fresh status check. */
  retrieve: (id: string) => Promise<NotionPage>;
  employerName: (id: string) => Promise<string | null>;
  sidecar?: (id: string) => SidecarEntry;
  now?: () => number;
}

export const REVIEW_TTL_MS = 60_000;

interface Hydrated {
  at: number;
  /** Server clock before the live read of the page began. */
  startedAt: number;
  entry: ReviewEntry | null;
  /** file name to current signed Notion URL */
  files: Map<string, { url: string; expires: number }>;
}

/** In-memory snapshots, each refreshed at most every 60 s. A failed refresh fails closed (no stale reuse). */
export function createReviewStore(deps: ReviewDeps) {
  const now = deps.now ?? Date.now;
  const sidecar = deps.sidecar ?? sidecarFor;
  let snapshot: ReviewSnapshot | undefined;
  let inflight: Promise<ReviewSnapshot> | undefined;
  const hydrated = new Map<string, Hydrated>();

  async function refresh(): Promise<ReviewSnapshot> {
    const pages = (await deps.load()).filter(isNeedsReview);
    const employerIds = new Map<string, string>();
    const ranked = pages.map((page) => {
      const employerId = worksAt(page)[0];
      if (employerId) employerIds.set(page.id, employerId);
      return projectReviewEntry(page, sidecar(page.id), {});
    });
    const entries = orderReview(ranked).map((item) => item.entry);
    snapshot = { at: now(), entries, ids: new Set(entries.map((entry) => entry.id)), employerIds };
    return snapshot;
  }

  async function current() {
    if (snapshot && now() - snapshot.at < REVIEW_TTL_MS) return snapshot;
    inflight ??= refresh().finally(() => {
      inflight = undefined;
    });
    try {
      return await inflight;
    } catch (error) {
      snapshot = undefined;
      throw error;
    }
  }

  /** The full page with its work, cached 60 s. entry is null when the page is no longer in Needs Review. */
  const pending = new Map<string, Promise<Hydrated>>();
  function hydrate(id: string, snap: ReviewSnapshot): Promise<Hydrated> {
    const hit = hydrated.get(id);
    if (hit && now() - hit.at < REVIEW_TTL_MS) return Promise.resolve(hit);
    // Twenty thumbnails ask at once; they share one read of the page.
    let job = pending.get(id);
    if (!job) {
      job = load(id, snap).finally(() => pending.delete(id));
      pending.set(id, job);
    }
    return job;
  }
  async function load(id: string, snap: ReviewSnapshot): Promise<Hydrated> {
    const startedAt = now();
    const page = await deps.retrieve(id);
    const files = new Map<string, { url: string; expires: number }>();
    let entry: ReviewEntry | null = null;
    if (isNeedsReview(page)) {
      const list = (prop(page, "Images")?.files as { name: string; type: string; file?: { url: string; expiry_time: string } }[] | undefined) ?? [];
      for (const item of list)
        if (item.type === "file" && item.file) files.set(item.name, { url: item.file.url, expires: Date.parse(item.file.expiry_time) });
      const employerId = snap.employerIds.get(id);
      const employer = employerId ? await deps.employerName(employerId).catch(() => null) : null;
      entry = projectReviewEntry(page, sidecar(id), employer && employerId ? { [employerId]: employer } : {}).entry;
    }
    const result = { at: now(), startedAt, entry, files };
    if (hydrated.size > 200) hydrated.clear();
    hydrated.set(id, result);
    return result;
  }

  return {
    current,
    /** Forgets what this instance holds about an entry after the owner's decision wrote to it. The next read goes to Notion. */
    invalidate(id: string) {
      hydrated.delete(id);
      pending.delete(id);
      snapshot = undefined;
    },
    /** Ids only (no entry data), for the rail badge. Same 60 s snapshot as the queue. */
    async ids() {
      return [...(await current()).ids];
    },
    async page(offset: number, limit: number) {
      const snap = await current();
      const start = Math.max(0, Math.floor(offset) || 0);
      const size = Math.min(Math.max(1, Math.floor(limit) || 12), 50);
      const slice = snap.entries.slice(start, start + size);
      const full = await Promise.all(slice.map((entry) => hydrate(entry.id, snap).then((h) => (h.entry ? { ...h.entry, confirmedAt: h.startedAt } : entry))));
      return { entries: full, total: snap.entries.length, nextOffset: start + size < snap.entries.length ? start + size : null };
    },
    /** A signed URL only when the page is, right now, in Needs Review and holds that file. */
    async signedUrl(pageId: string, file: string) {
      const snap = await current();
      if (!snap.ids.has(pageId)) return null;
      const signed = (await hydrate(pageId, snap)).files.get(file);
      return signed && signed.expires - now() > 5 * 60_000 ? signed.url : null;
    },
  };
}
