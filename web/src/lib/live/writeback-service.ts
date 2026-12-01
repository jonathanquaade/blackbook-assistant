import { retrieveDatabase, retrievePage } from "./notion";
import { writeNotion } from "./notion-write";
import { reviewStore } from "./review-service";
import type { WbDeps, WbSchema } from "./writeback";

/** Wires the writeback to the real Notion: reads through the read key, writes and the decision log through the write key. */
let schemaCache: { at: number; schema: WbSchema } | undefined;
let bot: string | undefined;
const shared = globalThis as unknown as { __blackbookWritebackDeps?: WbDeps };

export function writebackDeps(): WbDeps {
  return (
    shared.__blackbookWritebackDeps ?? {
      notion: {
        getPage: retrievePage,
        patchPage: writeNotion.patchPage,
        listComments: writeNotion.listComments,
        createComment: writeNotion.createComment,
      },
      schema: async () => {
        if (schemaCache && Date.now() - schemaCache.at < 10 * 60_000) return schemaCache.schema;
        const schema = await retrieveDatabase();
        schemaCache = { at: Date.now(), schema };
        return schema;
      },
      botId: async () => (bot ??= await writeNotion.botId()),
      now: () => new Date(),
      invalidate: (id) => reviewStore().invalidate(id),
    }
  );
}

/** Tests only: swap in a fake Notion. Pass undefined to restore the real one. */
export const setWritebackDepsForTest = (deps: WbDeps | undefined) => {
  shared.__blackbookWritebackDeps = deps;
};
