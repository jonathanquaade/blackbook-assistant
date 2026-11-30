import type { NotionPage } from "./projection";
import { liveSetting } from "./config";

const VERSION = "2022-06-28";
export const databaseId = () => liveSetting("NOTION_DATABASE_ID") ?? "50cacdf6-02f6-4685-942a-55d26caa27a9";

/** Read-only Notion client: database query and page retrieve. It never writes. */
async function notion<T>(pathname: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<T> {
  const token = liveSetting("NOTION_API_KEY");
  if (!token) throw new Error("NOTION_API_KEY is not set");
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`https://api.notion.com/v1/${pathname}`, {
      method: init.method,
      headers: { Authorization: `Bearer ${token}`, "Notion-Version": VERSION, "Content-Type": "application/json" },
      body: init.body ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 429 && attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, Number(response.headers.get("retry-after") ?? 1) * 1000));
      continue;
    }
    if (!response.ok) throw new Error(`Notion ${pathname}: HTTP ${response.status}`);
    return response.json() as Promise<T>;
  }
}

/** Verified entries rated 4 or 5. The caller re-checks eligibility on each page. */
export async function queryEligiblePages() {
  const pages: NotionPage[] = [];
  let cursor: string | undefined;
  do {
    const result = await notion<{ results: NotionPage[]; has_more: boolean; next_cursor: string | null }>(
      `databases/${databaseId()}/query`,
      {
        method: "POST",
        body: {
          page_size: 100,
          start_cursor: cursor,
          filter: {
            and: [
              { property: "Entry Status", select: { equals: "Verified" } },
              { or: [{ property: "Rating", select: { equals: "4" } }, { property: "Rating", select: { equals: "5" } }] },
            ],
          },
        },
      },
    );
    pages.push(...result.results);
    if (result.has_more && (!result.next_cursor || result.next_cursor === cursor))
      throw new Error("Notion returned an invalid pagination cursor");
    cursor = result.has_more ? (result.next_cursor ?? undefined) : undefined;
  } while (cursor);
  return pages;
}

/**
 * Every entry whose Entry Status is Needs Review, read-only, following Notion's 100 per page cursor.
 * The caller re-checks status on each page and strips fields it must not keep (Notes, Day Rate, Email).
 */
export async function queryNeedsReviewPages() {
  // Measured against the real database: with Images the query is ~4 s per 100 entries (2.6 MB), without it
  // ~0.5 s. Images are read per served page instead (retrievePage). Day Rate and Email are never requested.
  const wanted = [
    "Name", "Entry Status", "Type", "Capabilities", "Location", "Size", "Work Status", "Works At", "Works At Link",
    "Autonomy", "Website", "Instagram", "LinkedIn", "AI Notes", "Open Questions", "Source", "Rating", "Familiarity",
    "Worked Together", "Work With?", "Notes",
  ];
  const query = wanted.map((name) => `filter_properties=${encodeURIComponent(name)}`).join("&");
  const pages: NotionPage[] = [];
  let cursor: string | undefined;
  do {
    const result = await notion<{ results: NotionPage[]; has_more: boolean; next_cursor: string | null }>(
      `databases/${databaseId()}/query?${query}`,
      {
        method: "POST",
        body: { page_size: 100, start_cursor: cursor, filter: { property: "Entry Status", select: { equals: "Needs Review" } } },
      },
    );
    pages.push(...result.results);
    if (result.has_more && (!result.next_cursor || result.next_cursor === cursor))
      throw new Error("Notion returned an invalid pagination cursor");
    cursor = result.has_more ? (result.next_cursor ?? undefined) : undefined;
  } while (cursor);
  return pages;
}

/** The database schema (property names, types and select options). Read-only; carries no page data. */
export const retrieveDatabase = () =>
  notion<{ properties: Record<string, { type: string; select?: { options?: { name: string }[] }; multi_select?: { options?: { name: string }[] } }> }>(
    `databases/${databaseId()}`,
    { method: "GET" },
  );

export const retrievePage = (id: string) => notion<NotionPage>(`pages/${id}`, { method: "GET" });

export function pageTitle(page: NotionPage) {
  const title = Object.values(page.properties).find((property) => property.type === "title");
  const items = (title?.title as { plain_text: string }[] | undefined) ?? [];
  return items.map((item) => item.plain_text).join("").trim();
}
