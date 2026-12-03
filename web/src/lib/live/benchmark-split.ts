import { createHash } from "node:crypto";

/**
 * Deterministic split of benchmark briefs: the first byte of sha256(id) decides, so adding or
 * reordering briefs never moves an existing one. "tuning" is what relevance changes may be tuned
 * on; "heldout" is only looked at to confirm.
 */
export const benchmarkHalf = (id: string): "tuning" | "heldout" =>
  createHash("sha256").update(id).digest()[0] % 2 === 0 ? "tuning" : "heldout";
