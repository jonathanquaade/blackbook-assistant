/** Scores the parser on the held-out phrases in blackbook-location-heldout.json (expected filter/boost/none). */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

async function main() {
  const file = process.argv[2] ? path.resolve(process.argv[2]) : path.join(process.cwd(), "src/lib/live/brief.ts");
  const { parseLiveBrief } = await import(pathToFileURL(file).href);
  const rows: [string, "filter" | "boost" | "none", string[]][] = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "blackbook-location-heldout.json"), "utf8"),
  );
  let pass = 0;
  for (const [phrase, kind, countries] of rows) {
    const brief = parseLiveBrief(phrase);
    const want = [...countries].sort();
    const ok =
      JSON.stringify([...brief.locations].sort()) === JSON.stringify(kind === "filter" ? want : []) &&
      JSON.stringify([...(brief.boostLocations ?? [])].sort()) === JSON.stringify(kind === "boost" ? want : []);
    if (ok) pass++;
    else console.log(`MISS ${phrase} (want ${kind} ${want}) got filter=${brief.locations} boost=${brief.boostLocations ?? []}`);
  }
  console.log(`held-out phrases: ${pass} of ${rows.length}`);
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
