/**
 * The owner-only Review writeback allow-list, as constants. This file is the runtime copy of
 * blackbook/writeback-contract.json (the shared contract, which the Vercel build cannot read because the
 * upload is limited to web/). writeback-contract.test.ts fails if the two ever differ, and
 * scripts/tests/test_writeback_contract.py holds keeper's guard to the same JSON.
 * Decided by Jonathan, 2026-12-01: the web app may set Verified and the judgment fields ONLY as the direct
 * result of the owner pressing a decision button. Nothing automatic, no agent.
 */
import { EDITABLE } from "./review-schema";

export type Action = "approve" | "request-changes" | "reject";

export const JUDGMENT_FIELDS = ["Rating", "Worked Together", "Familiarity", "Work With?"] as const;
export const OWNER_PROPERTIES = ["Entry Status", "Status Last Verified", "Open Questions", "Notes"] as const;
export const NEVER_WRITTEN = ["Images", "Email", "Day Rate", "Source", "AI Notes", "Name", "Works At", "Works At Link"] as const;
export const STATUS_FROM = "Needs Review";
export const STATUS_AFTER: Record<Action, string> = { approve: "Verified", "request-changes": "Revisit", reject: "Rejected" };
export const NOTES_SIGNATURE = (date: string) => `Jonathan ${date} (Blackbook): `;
export const WRITEBACK_TIMEZONE = "Europe/London";
/**
 * Bot user ids of the web write integration, committed (not secret). Mirrors writeback_bot_ids in
 * blackbook/writeback-contract.json (a test holds them equal). Today: the existing "blacbook-assistant"
 * integration, shared with Keeper (Jonathan, 2026-12-01). If the list is empty, BLACKBOOK_WRITEBACK=1 is refused.
 */
/** The web's ONLY source of trusted bot ids (no env override). A mutable array so tests can list a fake bot. */
export const WRITEBACK_BOT_IDS: string[] = ["37df84ba-ae13-8165-ac87-00270311d6dc"];

/** Every Notion property the writeback may ever send, nothing else. */
export const WRITABLE: readonly string[] = [...EDITABLE, ...OWNER_PROPERTIES];

export const CONTRACT_SNAPSHOT = {
  editable_fields: [...EDITABLE],
  judgment_fields: [...JUDGMENT_FIELDS],
  owner_properties: [...OWNER_PROPERTIES],
  never_written: [...NEVER_WRITTEN],
  entry_status: { from: STATUS_FROM, ...STATUS_AFTER },
  timezone: WRITEBACK_TIMEZONE,
  writeback_bot_ids: [...WRITEBACK_BOT_IDS],
};
