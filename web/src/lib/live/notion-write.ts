import { liveSetting } from "./config";
import { databaseId } from "./notion";

/**
 * The ONLY module that writes to Notion from the web app (SPEC stage 3, owner-only Review writeback).
 * notion.ts stays read-only and a test scans for it. This uses a separate integration key,
 * NOTION_WRITE_API_KEY, which exists in the Production environment only (never Preview). Verbs: PATCH a
 * page, list and create page comments (the decision log), and read the bot's own user id. Nothing else.
 * A PATCH is never retried blindly: after a timeout or 5xx the caller reads the page back first.
 */
const VERSION = "2022-06-28";
const MIN_GAP_MS = 400; // about 2.5 requests per second per instance

export class NotionWriteError extends Error {
  constructor(public status: number, label: string) {
    super(`Notion ${label}: HTTP ${status || "network"}`);
  }
}

let last = 0;
async function call<T>(pathname: string, method: "GET" | "POST" | "PATCH", body?: unknown): Promise<T> {
  const token = liveSetting("NOTION_WRITE_API_KEY");
  if (!token) throw new NotionWriteError(0, "write key not set");
  for (let attempt = 0; ; attempt++) {
    const wait = last + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    last = Date.now();
    let response: Response;
    try {
      response = await fetch(`https://api.notion.com/v1/${pathname}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Notion-Version": VERSION, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new NotionWriteError(0, pathname.split("?")[0].replace(/[0-9a-f-]{32,36}/gi, ":id"));
    }
    if (response.status === 429 && attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, Number(response.headers.get("retry-after") ?? 1) * 1000));
      continue;
    }
    if (!response.ok) throw new NotionWriteError(response.status, pathname.split("?")[0].replace(/[0-9a-f-]{32,36}/gi, ":id"));
    return response.json() as Promise<T>;
  }
}

export interface NotionComment {
  id: string;
  created_by?: { id?: string };
  rich_text: { plain_text?: string }[];
}

export const writeNotion = {
  patchPage: (id: string, properties: Record<string, unknown>) => call<unknown>(`pages/${id}`, "PATCH", { properties }),
  createComment: (pageId: string, richText: unknown[]) => call<unknown>("comments", "POST", { parent: { page_id: pageId }, rich_text: richText }),
  async listComments(pageId: string): Promise<NotionComment[]> {
    const out: NotionComment[] = [];
    let cursor: string | undefined;
    do {
      const result = await call<{ results: NotionComment[]; has_more: boolean; next_cursor: string | null }>(
        `comments?block_id=${pageId}&page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`,
        "GET",
      );
      out.push(...result.results);
      cursor = result.has_more ? (result.next_cursor ?? undefined) : undefined;
    } while (cursor);
    return out;
  },
  /** The write integration's own user id: the only author whose decision-log comments are trusted. */
  botId: async () => (await call<{ id: string }>("users/me", "GET")).id,
  /** The database the writeback is aimed at (for logs and the README only). */
  databaseId,
};
