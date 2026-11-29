import { projectPage, type NotionPage, type NotionProperty } from "./projection";
import { sidecarFor, type SidecarEntry } from "./review-sidecar";

/**
 * Stage 2 shadow Review: Jonathan's real Needs Review entries, read-only. The client payload
 * (ReviewEntry) is an explicit allow-list. Notes is read only to rank entries and never stored in
 * it; Day Rate and Email are never read at all.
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
  type: string;
  capabilities: string[];
  countries: string[];
  size: string | null;
  workStatus: string;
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
  lastEdited: string;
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
    type: base.type,
    capabilities: base.capabilities,
    countries: multi(prop(page, "Country") ?? prop(page, "Location")),
    size: select(prop(page, "Size")),
    workStatus: base.workStatus,
    employer: employerId ? employerNames[employerId] : null,
    employerHost: host(linkUrl),
    autonomy: select(prop(page, "Autonomy")),
    website: url(prop(page, "Website")),
    instagram: url(prop(page, "Instagram")),
    linkedin: url(prop(page, "LinkedIn")),
    aiNotes: text(prop(page, "AI Notes")),
    openQuestions: text(prop(page, "Open Questions")),
    source: text(prop(page, "Source")),
    rating: select(prop(page, "Rating")),
    familiarity: select(prop(page, "Familiarity")),
    workedTogether: select(prop(page, "Worked Together")),
    workWith: select(prop(page, "Work With?")),
    reviewerVerdict: sidecar.verdict,
    lastEdited: page.last_edited_time,
    items,
    embeds,
  };
  return { entry, hasNotes: text(prop(page, "Notes")).length > 0 };
}

/** Decision value first: Notes written, reviewer pass, most images, newest edit. */
export function orderReview(entries: RankedEntry[]) {
  const imageCount = (item: RankedEntry) => item.entry.items.length;
  return [...entries].sort(
    (a, b) =>
      Number(b.hasNotes) - Number(a.hasNotes) ||
      Number(b.entry.reviewerVerdict === "pass") - Number(a.entry.reviewerVerdict === "pass") ||
      imageCount(b) - imageCount(a) ||
      b.entry.lastEdited.localeCompare(a.entry.lastEdited) ||
      a.entry.id.localeCompare(b.entry.id),
  );
}

interface Signed {
  url: string;
  expires: number;
}
export interface ReviewSnapshot {
  at: number;
  entries: ReviewEntry[];
  /** `${pageId}/${file}` to the current signed Notion URL, for pages in Needs Review only. */
  files: Map<string, Signed>;
}

export interface ReviewDeps {
  load: () => Promise<NotionPage[]>;
  employerName: (id: string) => Promise<string | null>;
  sidecar?: (id: string) => SidecarEntry;
  now?: () => number;
}

export const REVIEW_TTL_MS = 60_000;

/** One in-memory snapshot, refreshed at most every 60 s. A failed refresh fails closed (no stale reuse). */
export function createReviewStore(deps: ReviewDeps) {
  const now = deps.now ?? Date.now;
  let snapshot: ReviewSnapshot | undefined;
  let inflight: Promise<ReviewSnapshot> | undefined;

  async function refresh(): Promise<ReviewSnapshot> {
    const pages = (await deps.load()).filter(isNeedsReview);
    const ids = [...new Set(pages.flatMap(worksAt))];
    const employerNames: Record<string, string> = {};
    for (let i = 0; i < ids.length; i += 8)
      await Promise.all(
        ids.slice(i, i + 8).map(async (id) => {
          const name = await deps.employerName(id).catch(() => null);
          if (name) employerNames[id] = name;
        }),
      );
    const files = new Map<string, Signed>();
    const ranked = pages.map((page) => {
      const list = (prop(page, "Images")?.files as { name: string; type: string; file?: { url: string; expiry_time: string } }[] | undefined) ?? [];
      for (const item of list)
        if (item.type === "file" && item.file) files.set(`${page.id}/${item.name}`, { url: item.file.url, expires: Date.parse(item.file.expiry_time) });
      return projectReviewEntry(page, (deps.sidecar ?? sidecarFor)(page.id), employerNames);
    });
    snapshot = { at: now(), entries: orderReview(ranked).map((item) => item.entry), files };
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

  return {
    current,
    async page(offset: number, limit: number) {
      const { entries } = await current();
      const start = Math.max(0, Math.floor(offset) || 0);
      const size = Math.min(Math.max(1, Math.floor(limit) || 12), 50);
      const slice = entries.slice(start, start + size);
      return { entries: slice, total: entries.length, nextOffset: start + size < entries.length ? start + size : null };
    },
    /** A signed URL only when the page is, right now, in Needs Review and holds that file. */
    async signedUrl(pageId: string, file: string) {
      const { files } = await current();
      const signed = files.get(`${pageId}/${file}`);
      return signed && signed.expires - now() > 5 * 60_000 ? signed.url : null;
    },
  };
}
