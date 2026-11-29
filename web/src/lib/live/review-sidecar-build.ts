import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "./paths";
import { readJson, slimManifest, slimUnsure, slimVerdict, type Sidecar } from "./review-sidecar";

// Build-time only (scripts/build-index.ts). Kept out of review-sidecar.ts so no route module does a
// directory scan, which would make the bundler trace the whole project into the function.
/** Reads the whole repository into a sidecar. Used at build time only. */
export function buildSidecar(root = repoRoot()): Sidecar {
  const out: Sidecar = {};
  const assets = path.join(root, "assets");
  const feedback = path.join(root, "state", "review-feedback");
  const ids = new Set<string>();
  for (const dir of [assets, feedback]) {
    try {
      for (const entry of fs.readdirSync(dir)) {
        const id = entry.replace(/\.json$/, "");
        if (/^[0-9a-f-]{32,36}$/.test(id)) ids.add(id);
      }
    } catch {
      // A missing directory just means nothing to bundle from it.
    }
  }
  // Provenance only adds an entry when it carries an unsure field; other provenance is never bundled.
  const provenance = path.join(root, "state", "provenance");
  try {
    for (const file of fs.readdirSync(provenance)) {
      const id = file.replace(/\.json$/, "");
      if (/^[0-9a-f-]{32,36}$/.test(id) && slimUnsure(readJson(path.join(provenance, file))).length > 0) ids.add(id);
    }
  } catch {
    // No provenance directory: nothing to flag.
  }
  for (const id of ids)
    out[id] = {
      verdict: slimVerdict(readJson(path.join(feedback, `${id}.json`))),
      manifest: slimManifest(readJson(path.join(assets, id, "manifest.json"))),
      unsure: slimUnsure(readJson(path.join(root, "state", "provenance", `${id}.json`))),
    };
  return out;
}
