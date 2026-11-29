import { pageTitle, queryNeedsReviewPages, retrieveDatabase, retrievePage } from "./notion";
import { buildEditSchema, type EditField } from "./review-schema";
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

/** The edit field set from the live Notion schema, cached for 10 minutes. A failed read is never cached. */
const schemaCache = globalThis as unknown as { __blackbookEditSchema?: { at: number; fields: EditField[] } };
export async function editSchema(): Promise<EditField[]> {
  const hit = schemaCache.__blackbookEditSchema;
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.fields;
  const fields = buildEditSchema((await retrieveDatabase()).properties);
  schemaCache.__blackbookEditSchema = { at: Date.now(), fields };
  return fields;
}
