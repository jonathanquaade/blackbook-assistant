import { pageTitle, queryNeedsReviewPages, retrievePage } from "./notion";
import { createReviewStore } from "./review";

const names = new Map<string, { name: string; at: number }>();
async function employerName(id: string) {
  const hit = names.get(id);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.name;
  const page = await retrievePage(id);
  if (page.in_trash || page.archived || page.is_archived) return null;
  const name = pageTitle(page);
  names.set(id, { name, at: Date.now() });
  return name || null;
}

const shared = globalThis as unknown as { __blackbookReview?: ReturnType<typeof createReviewStore> };
export const reviewStore = () => (shared.__blackbookReview ??= createReviewStore({ load: queryNeedsReviewPages, retrieve: retrievePage, employerName }));
