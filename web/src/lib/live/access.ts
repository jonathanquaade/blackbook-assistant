import { NextResponse } from "next/server";
import { liveSetting } from "./config";
import { requireOwner } from "./guard";
import { WRITEBACK_BOT_IDS } from "./writeback-contract";

/**
 * Review is an admin-level feature (Jonathan, 2026-12-01): only the owner login may review portfolios or
 * write back to Notion. Other roles may come later, so access is a role on a session and every Review route
 * asks `canReview(session)` instead of just "is it the owner". Today the only login is the owner, who is the
 * only `admin`. There is no other user path.
 */
export type Role = "admin";
export interface Session {
  user: string;
  role: Role;
}

export const canReview = (session: Session | null | undefined) => session?.role === "admin";

/** Null (and a response to send) unless the caller is signed in as an admin who may review. */
export async function requireReviewer(headers: Headers): Promise<{ denied: NextResponse } | { session: Session }> {
  const denied = await requireOwner(headers);
  if (denied) return { denied };
  const session: Session = { user: "jonathan", role: "admin" };
  if (!canReview(session)) return { denied: new NextResponse(null, { status: 403, headers: { "Cache-Control": "private, no-store" } }) };
  return { session };
}

export type WritebackMode = "off" | "dry" | "on";
export interface WritebackConfig {
  mode: WritebackMode;
  /** Page ids allowed in "on" mode (the optional pilot list), normalised. Null means no restriction (all Needs Review entries) in "on", and is always null outside "on". */
  pilot: string[] | null;
  /** True when BLACKBOOK_WRITEBACK=1 was set on a Vercel preview, which can never write, so it behaves as dry. */
  preview?: boolean;
}

export const normaliseId = (id: string) => id.replace(/-/g, "").toLowerCase();

/**
 * The write key: NOTION_WRITE_API_KEY if set, otherwise the shared NOTION_API_KEY (Jonathan, 2026-12-01: one
 * integration, minimum setup). Only this file and notion-write.ts may read keys for writing; a test scans for it.
 * Trade-off: Keeper and agents share this integration, so the decision-log author check alone cannot prove a
 * comment came from the Review button (see README, "Shared integration").
 */
export const writeKey = () => liveSetting("NOTION_WRITE_API_KEY")?.trim() || liveSetting("NOTION_API_KEY")?.trim() || undefined;

/** Live writes happen only on Vercel Production, or off Vercel entirely (local runs and tests). Previews share the key and must never write. */
const mayGoLive = () => {
  const env = process.env.VERCEL_ENV;
  return !env || env === "production";
};

/**
 * The kill switch. BLACKBOOK_WRITEBACK unset or anything but "dry" or "1" is off. "dry" computes and
 * returns the planned diff and never writes. "1" writes, and only when a write key exists and this is Vercel
 * Production (or not Vercel); on a preview "1" behaves as "dry". BLACKBOOK_WRITEBACK_IDS is an optional pilot
 * list: non-empty restricts writes to those page ids, unset or empty allows every Needs Review entry.
 */
export function writebackConfig(): WritebackConfig {
  const flag = liveSetting("BLACKBOOK_WRITEBACK")?.trim();
  if (flag === "dry") return { mode: "dry", pilot: null };
  if (flag !== "1") return { mode: "off", pilot: null };
  if (!mayGoLive()) return { mode: "dry", pilot: null, preview: true };
  if (!writeKey()) return { mode: "off", pilot: null };
  const ids = (liveSetting("BLACKBOOK_WRITEBACK_IDS") ?? "").split(",").map((id) => normaliseId(id.trim())).filter(Boolean);
  return { mode: "on", pilot: ids.length ? ids : null };
}

export const pilotAllows = (config: WritebackConfig, pageId: string) =>
  config.mode === "dry" || (config.mode === "on" && (config.pilot === null || config.pilot.includes(normaliseId(pageId))));

/**
 * The web trusts ONLY the committed writeback_bot_ids (blackbook/writeback-contract.json, mirrored in
 * writeback-contract.ts). There is no env override on the web side: a deploy setting must not be able to
 * widen who may write. `committed` is a parameter for tests only.
 */
/** Ids compare lowercase with dashes stripped (keeper does the same), so a pasted or dashed id still matches. */
export const allowedBotIds = (committed: readonly string[] = WRITEBACK_BOT_IDS) => committed.map(normaliseId);

/**
 * writebackConfig() plus the bot-id rule: live writes (mode "on") are refused unless the write key's own bot
 * id (GET /v1/users/me, cached by the caller) is in the committed list. Writeback can therefore never be live
 * without keeper knowing whose decision-log comments to trust. If the id cannot be read, or is not listed,
 * the mode falls back to off.
 */
export async function resolveWriteback(botId: () => Promise<string>, committed: readonly string[] = WRITEBACK_BOT_IDS): Promise<WritebackConfig & { refused?: string }> {
  const config = writebackConfig();
  if (config.mode !== "on") return config;
  try {
    if (allowedBotIds(committed).includes(normaliseId(await botId()))) return config;
    return { mode: "off", pilot: null, refused: "The write integration's bot id is not in blackbook/writeback-contract.json." };
  } catch {
    return { mode: "off", pilot: null, refused: "The write integration could not be identified." };
  }
}

/** Setup help: the write key's bot id when a write key is set but that id is not in the committed list, else null. */
export async function unlistedWriteBot(botId: () => Promise<string>, committed: readonly string[] = WRITEBACK_BOT_IDS): Promise<string | null> {
  if (!writeKey()) return null;
  try {
    const id = await botId();
    return allowedBotIds(committed).includes(normaliseId(id)) ? null : id;
  } catch {
    return null;
  }
}
