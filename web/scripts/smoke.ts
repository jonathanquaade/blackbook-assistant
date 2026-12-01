/**
 * Production smoke test. Run after `npm run build`.
 *
 * Lesson (2026-11-22): a Vercel preview built fine and then 500'd on /explore because the page module
 * statically reached @huggingface/transformers, whose onnxruntime-node was not in the traced files, so the
 * module threw at load. Unit tests and the build cannot see that. This starts the real `next start` with a
 * small index built from the backup and asserts the owner pages answer without crashing, even when Notion
 * is unreachable (eligibility must then fail closed with 503, never 500).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const password = "smoke-test-password-123";
const auth = "Basic " + Buffer.from(`jonathan:${password}`).toString("base64");
const env = {
  ...process.env,
  VERCEL: "1",
  BLACKBOOK_OWNER_PASSWORD: password,
  BLACKBOOK_ALLOW_HTTP_LOOPBACK: "1",
  NOTION_API_KEY: "ntn_dummy_smoke_key",
  // Keep the sandbox's real Notion creds and proxies out of the picture: Notion must look unreachable.
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  https_proxy: "http://127.0.0.1:9",
  http_proxy: "http://127.0.0.1:9",
};

const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

/** Vercel ships only traced files, so what the build traced is what production can load. */
function checkTraces() {
  const traced = (file: string): string[] => JSON.parse(fs.readFileSync(path.join(".next/server/app", file), "utf8")).files;
  const explore = traced("explore/page.js.nft.json");
  check(!explore.some((f) => /@huggingface\/transformers|onnxruntime/.test(f)), "/explore trace does not pull the ONNX runtime");
  for (const route of ["review/page.js.nft.json", "api/review/route.js.nft.json", "api/review-media/route.js.nft.json"])
    check(!traced(route).some((f) => /@huggingface\/transformers|onnxruntime/.test(f)), `${route.replace(".js.nft.json", "")} trace does not pull the ONNX runtime`);
  const search = traced("api/search/route.js.nft.json");
  for (const needle of [
    "onnxruntime-node/dist/index.js",
    "onnxruntime-node/bin/napi-v6/linux/x64/onnxruntime_binding.node",
    "onnxruntime-common/dist/",
    "transformers/dist/transformers.node.mjs",
  ])
    check(search.some((f) => f.includes(needle)), `/api/search trace includes ${needle}`);
  check(!search.some((f) => /napi-v6\/(darwin|win32)|napi-v6\/linux\/arm64/.test(f)), "/api/search trace excludes other platforms' ONNX binaries");
  check(!search.some((f) => /providers_(cuda|tensorrt)/.test(f)), "/api/search trace excludes the cuda and tensorrt providers");
  check(!search.some((f) => /sharp-(libvips-)?linuxmusl|sharp-wasm32/.test(f)), "/api/search trace excludes musl and wasm sharp");
}

/**
 * Vercel's function limit is 250 MB unzipped; fail well before it. Each function ships its own trace plus
 * the instrumentation trace (every route's nft lists instrumentation.js), and /api/search also ships the
 * embedding model, which is downloaded at deploy build and absent here, so it gets a fixed allowance.
 */
const MAX_ROUTE_MB = 220;
const MODEL_ALLOWANCE_MB = 40;
function walkNft(dir: string, out: string[] = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkNft(full, out);
    else if (entry.name.endsWith(".nft.json")) out.push(full);
  }
  return out;
}
const tracedFiles = (nft: string) =>
  (JSON.parse(fs.readFileSync(nft, "utf8")).files as string[]).map((rel) => path.resolve(path.dirname(nft), rel));
function checkRouteSizes() {
  const server = path.join(".next", "server");
  const instrumentationNft = path.join(server, "instrumentation.js.nft.json");
  const shared = fs.existsSync(instrumentationNft) ? tracedFiles(instrumentationNft) : [];
  for (const nft of walkNft(server).sort()) {
    const seen = new Set<string>();
    let bytes = 0;
    for (const file of [...tracedFiles(nft), ...shared]) {
      if (seen.has(file)) continue;
      seen.add(file);
      try {
        const stat = fs.statSync(file);
        if (stat.isFile()) bytes += stat.size;
      } catch {
        // Missing optional file: contributes nothing.
      }
    }
    const route = path.relative(server, nft);
    const mb = bytes / 1024 / 1024 + (route.startsWith(path.join("app", "api", "search")) ? MODEL_ALLOWANCE_MB : 0);
    check(mb <= MAX_ROUTE_MB, `${route} ships about ${mb.toFixed(1)} MB with instrumentation${route.includes("search") ? " and model" : ""} (limit ${MAX_ROUTE_MB})`);
  }
}

async function main() {
  if (!fs.existsSync(path.join(".next", "BUILD_ID"))) throw new Error("Run `npm run build` first.");
  checkTraces();
  checkRouteSizes();
  const built = spawnSync("npx", ["tsx", "scripts/build-index.ts", "--from-backup"], {
    env: { ...env, BLACKBOOK_BUILD_INDEX: "1" },
    encoding: "utf8",
  });
  if (built.status !== 0) throw new Error(`Index build failed: ${built.stdout}${built.stderr}`);
  // Pretend vectors exist so the query path really tries to load the embedding runtime (it must degrade).
  const indexFile = path.join(".blackbook-index", "index.json");
  const index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
  index.hasVectors = true;
  fs.writeFileSync(indexFile, JSON.stringify(index));

  const port = await freePort();
  const server = spawn("npx", ["next", "start", "--hostname", "127.0.0.1", "--port", String(port)], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  server.stdout.on("data", (chunk) => (log += chunk));
  server.stderr.on("data", (chunk) => (log += chunk));
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      up = await fetch(base, { redirect: "manual" }).then(() => true, () => false);
      if (!up) await new Promise((r) => setTimeout(r, 500));
    }
    check(up, "server started");
    if (!up) throw new Error("server did not start");

    const unauth = await fetch(`${base}/explore`, { redirect: "manual" });
    check(unauth.status === 401 || unauth.status === 403, `/explore without credentials is refused (${unauth.status})`);

    const explore = await fetch(`${base}/explore`, { headers: { authorization: auth }, redirect: "manual" });
    const html = await explore.text();
    check(explore.status === 200, `/explore with credentials returns 200 (${explore.status})`);
    check(!html.includes("This page couldn"), "/explore does not render the error page");

    const reviewUnauth = await fetch(`${base}/review`, { redirect: "manual" });
    check(reviewUnauth.status === 401, `/review without credentials is refused (${reviewUnauth.status})`);
    const review = await fetch(`${base}/review`, { headers: { authorization: auth }, redirect: "manual" });
    const reviewHtml = await review.text();
    check(review.status === 200, `/review with credentials returns 200 (${review.status})`);
    check(!reviewHtml.includes("This page couldn"), "/review does not render the error page");
    const shortlistUnauth = await fetch(`${base}/shortlist`, { redirect: "manual" });
    check(shortlistUnauth.status === 401, `/shortlist without credentials is refused (${shortlistUnauth.status})`);
    check(Boolean(shortlistUnauth.headers.get("www-authenticate")), "/shortlist asks for Basic auth (WWW-Authenticate)");
    const shortlist = await fetch(`${base}/shortlist`, { headers: { authorization: auth }, redirect: "manual" });
    check(shortlist.status === 200, `/shortlist with credentials returns 200 (${shortlist.status})`);
    for (const api of ["/api/review", "/api/review/schema", "/api/review-media?page=00000000-0000-0000-0000-000000000001&file=a.jpg"]) {
      const denied = await fetch(`${base}${api}`, { redirect: "manual" });
      check(denied.status === 401, `${api.split("?")[0]} without credentials is refused (${denied.status})`);
      const open = await fetch(`${base}${api}`, { headers: { authorization: auth }, redirect: "manual" });
      check(open.status === 503, `${api.split("?")[0]} with credentials and Notion unreachable fails closed with 503 (${open.status})`);
    }

    // Owner writeback (stage 3): closed without credentials, and shadow (403, no Notion call) by default with them.
    for (const [api, method] of [["/api/review/decision", "POST"], ["/api/review/undo", "POST"], ["/api/review/mode", "GET"]] as const) {
      const denied = await fetch(`${base}${api}`, { method, body: method === "POST" ? "{}" : undefined, redirect: "manual" });
      check(denied.status === 401, `${api} without credentials is refused (${denied.status})`);
    }
    const shadow = await fetch(`${base}/api/review/decision`, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: "{}" });
    check(shadow.status === 403, `/api/review/decision is shadow (403) while BLACKBOOK_WRITEBACK is unset (${shadow.status})`);
    const mode = await fetch(`${base}/api/review/mode`, { headers: { authorization: auth } });
    check(mode.status === 200 && (await mode.json()).mode === "off", "/api/review/mode reports off by default");

    const search = await fetch(`${base}/api/search`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ query: "brand identity designer" }),
    });
    const body = await search.text();
    check(search.status === 200 || search.status === 503, `/api/search returns 200 or 503, never 500 (${search.status})`);
    check(!body.includes("Search failed"), "/api/search did not hit its generic failure path");
  } finally {
    server.kill("SIGTERM");
  }
  if (failures.length) {
    console.error("Server log:\n" + log.slice(-3000));
    process.exit(1);
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
