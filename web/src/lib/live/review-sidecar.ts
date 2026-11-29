import fs from "node:fs";
import path from "node:path";
import { bundleDir, repoRoot } from "./paths";
import type { ManifestItem } from "./projection";
import { EDITABLE } from "./review-schema";

/**
 * Per-entry facts the Review page needs that Notion does not hold: the work captions from
 * assets/<page-id>/manifest.json and the reviewer's verdict from state/review-feedback/<page-id>.json.
 * Only the verdict word is kept from a report (never its evidence), and only allow-listed manifest
 * fields. Built into .blackbook-index/review-sidecar.json at deploy time; read straight from the
 * repository when that file is absent (self-hosted, dev).
 */
/** A field the agent flagged as unsure or low confidence. Only the field name, reason and confidence. */
export interface UnsureField {
  field: string;
  reason: string | null;
  confidence: number | null;
}
export const UNSURE_BELOW = 0.9;
export interface SidecarEntry {
  verdict: string | null;
  manifest: ManifestItem[];
  /** From state/provenance/<id>.json fields[F].unsure / .confidence. Never any other provenance. */
  unsure?: UnsureField[];
}
export type Sidecar = Record<string, SidecarEntry>;

export const sidecarFile = () => path.join(bundleDir(), "review-sidecar.json");

export const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

export function slimManifest(raw: unknown): ManifestItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => {
      const slim: ManifestItem = {};
      for (const key of ["file", "caption", "link", "url", "type"] as const)
        if (typeof item[key] === "string") slim[key] = item[key] as string;
      if (item.rejected === true) slim.rejected = true;
      if (item.context_shot === true) slim.context_shot = true;
      return slim;
    });
}

/** Unsure means `unsure` is a non-empty string, or `confidence` is a number below 0.9. Only editable schema fields can be flagged: never Notes, Email, Day Rate or machinery. */
export function slimUnsure(raw: unknown): UnsureField[] {
  const fields = raw && typeof raw === "object" ? (raw as { fields?: unknown }).fields : null;
  if (!fields || typeof fields !== "object") return [];
  const out: UnsureField[] = [];
  for (const [field, value] of Object.entries(fields as Record<string, unknown>)) {
    if (!(EDITABLE as readonly string[]).includes(field) || !value || typeof value !== "object") continue;
    const { unsure, confidence } = value as { unsure?: unknown; confidence?: unknown };
    const reason = typeof unsure === "string" && unsure.trim() ? unsure.trim().slice(0, 400) : null;
    const score = typeof confidence === "number" && Number.isFinite(confidence) ? confidence : null;
    if (reason || (score !== null && score < UNSURE_BELOW)) out.push({ field, reason, confidence: score });
  }
  return out;
}

export function slimVerdict(raw: unknown): string | null {
  const verdict = raw && typeof raw === "object" ? (raw as { verdict?: unknown }).verdict : null;
  return typeof verdict === "string" ? verdict : null;
}

const cache = globalThis as unknown as { __blackbookSidecar?: { mtime: number; data: Sidecar } };

/** The bundled sidecar when present, else a live read of the repository for just this entry. */
export function sidecarFor(pageId: string): SidecarEntry {
  try {
    const file = sidecarFile();
    const mtime = fs.statSync(file).mtimeMs;
    if (cache.__blackbookSidecar?.mtime !== mtime) cache.__blackbookSidecar = { mtime, data: JSON.parse(fs.readFileSync(file, "utf8")) as Sidecar };
    return cache.__blackbookSidecar.data[pageId] ?? { verdict: null, manifest: [] };
  } catch {
    const root = repoRoot();
    return {
      verdict: slimVerdict(readJson(path.join(root, "state", "review-feedback", `${pageId}.json`))),
      manifest: slimManifest(readJson(path.join(root, "assets", pageId, "manifest.json"))),
      unsure: slimUnsure(readJson(path.join(root, "state", "provenance", `${pageId}.json`))),
    };
  }
}
