# Entry review checklist (the reviewer's gate)

The reviewer is an INDEPENDENT agent. It did not capture the work, so it grades it
without the doer's bias. This file is the checklist it runs against every entry
before the entry may reach Jonathan. The reviewer MAINTAINS this file: when
Jonathan's v1 feedback reveals a miss, the reviewer adds/sharpens a check here and
logs the correction to `state/reviewer-corrections.jsonl`.

The reviewer checks COMPLETENESS and CORRECTNESS, never taste. Work With?, Rating,
Worked Together and Familiarity are Jonathan's alone; the reviewer never asserts them.

## How the reviewer runs (v1 -> v2)

- **v1 (calibration):** evaluate every entry, write a report (each item PASS/FAIL +
  one-line evidence), flip the entry to Needs Review, and surface the report to
  Jonathan alongside the entry. His corrections tune this checklist. Goal: learn his
  bar. The report is written to `state/review-feedback/<page-id>.json`.
- **v2 (production):** the reviewer GATES. FAIL on any item -> bounce to the
  scraper/scout with specific feedback (`state/review-feedback/<page-id>.json`), up
  to a retry cap of 2; if it still fails, escalate to Jonathan with the reason. PASS
  -> flip to Needs Review. The full report is surfaced to Jonathan for a ~5% random
  sample only (a spot-check on the reviewer itself, "the chef tastes a few plates").

A FAIL is specific and actionable. Not "images weak" but "3 of 5 images are the same
Bose project from different angles; need 3+ distinct projects" -- the scraper has to
know exactly what to fix.

## The checks

### A. Work / images (the Zuzanna failures live here)
- [ ] **Project diversity.** Images span at least 3 DISTINCT projects, not multiple
      angles/crops of one. FAIL if captions repeat the same project (e.g. three
      "Bose ..." shots) or if image hashes/look are near-identical.
- [ ] **Depth over breadth.** Goes inside projects (spreads, screens, interiors),
      not only hero/cover shots.
- [ ] **On-capability.** The captured work matches the tagged Capabilities. A Sound
      designer's entry shows their sound work (embedded), not brand side-projects; a
      Photographer's shows photos. Off-capability capture = FAIL.
- [ ] **Context shots present AND correct.** A screenshot of the real WEBSITE
      homepage AND a screenshot of the real INSTAGRAM PROFILE page. Open each and
      confirm it is what its caption claims: an image captioned "Instagram profile"
      must actually be instagram.com, NOT another website screenshot. Mislabeled
      context shot = FAIL.
      EXCEPTION (IG throttle): if the Instagram profile screenshot is genuinely
      unobtainable logged-out (IG serves a "Something went wrong" error page under
      rate-limiting) AND the broken capture is marked rejected, the block is documented
      in AI Notes, and the entry is queued to state/ig-queue.json for a logged-in ig.py
      grab, that is the sanctioned path (CLAUDE.md: a queued logged-in capture is not a
      reason to hold an entry out of Needs Review) and is NOT a fail. The WEBSITE context
      shot must still be present and correct. An error-page or mislabeled shot that is
      NOT rejected+documented+queued is still a FAIL.
- [ ] **No uncaptioned images.** Every image names its project + source link. Prefer
      fewer named images over more anonymous ones.
- [ ] **Embeds for video/audio.** If a project page had a YouTube/Vimeo/SoundCloud
      etc., it is embedded (with a thumbnail preview image + linked caption), not
      screenshotted or skipped. Video/audio/writing creatives still have images too
      (never embeds-only).
- [ ] **Absence is explained.** If a source genuinely has no usable work (dead site,
      gated, IG-only + throttled), AI Notes says so and the IG queue is used -- the
      entry is not silently thin.
- [ ] **Body structure is clean (no orphan blocks).** The Notion page body must have
      exactly the blocks produced by the most recent upload: h2 "Work", work items,
      divider. FAIL if body-reset was not run before upload and residue blocks from a
      prior upload appear above the Work heading or are duplicated. Verify by checking
      block count via keeper.api (expected ~2 + items, not 2x). (Field.io, 2026-07-11:
      a successful upload without a prior body-reset left 5 orphan blocks above the
      Work heading and duplicated context shots.)
- [ ] **Body is not empty after a bounce-fix.** When re-reviewing a bounce, verify the
      LIVE page state via the Notion API (block count + the Images property), never
      trust manifest.json alone as proof a fix reached Notion. A corrected manifest
      means nothing if `keeper.py upload` was never re-run after it; a stray second
      `body-reset` with no follow-up `upload` leaves 0 body blocks and a stale Images
      property (still carrying the very file the fix rejected), which is WORSE than
      the original failure. FAIL if block count is 0 or the Images property still
      contains a file flagged `rejected: true` in the manifest. (Boulevard LAB,
      2026-07-26: manifest fix was correct on attempt 2, but body-reset was run a
      second time without a following upload, leaving the live page with 0 blocks and
      the Images property still listing the rejected ink-cartridge photo; caught only
      by checking the live API, not the manifest.)

### B. Scout completeness (the scraper inherits a finished metadata entry)
- [ ] **Type classified** (Person/Studio/Agency/Foundry/Publication).
- [ ] **All findable links present:** Website (canonical root), Instagram (full URL,
      verified right person), LinkedIn, public Email. A missing link is usually a
      skipped search, not an absence -- FAIL if an obvious search would have found it.
- [ ] **Capabilities tagged** per TAXONOMY.md (objective, what they CAN DO).
      CALIBRATION (2026-07-12): on MIGRATED entries the Capabilities field is
      `set_by: jonathan` and LOCKED (the contract: "Notes and Capabilities stay
      jonathan on migrated entries; propose changes via Open Questions"). The scout
      CANNOT overwrite it. So if evidence supports ADDITIONAL tags and the scout has
      filed an Open Question proposing them, that is the CORRECT contract-compliant
      output -- treat it as PASS, do NOT FAIL/bounce demanding the tags be written.
      Only FAIL this check when the EXISTING tag is wrong/off-capability, or when
      Capabilities is agent/clipper-set (not locked) AND an obvious tag is missing
      with no Open Question raised. Reviewers repeatedly bounced locked-Capabilities +
      OQ entries (Anyways, Base Design, A Practice, 2026-07-12); this note ends that.
- [ ] **Country / Size / Work Status** set, with Work Status resolved by the
      objective multi-source rule (not a vibe), and the sources named in AI Notes.
- [ ] **Autonomy** estimated (set_by agent) with reasoning, grounded in real work
      history. CALIBRATION (2026-06-21): Autonomy is a PERSON-level Storonsky judgment
      ("can they run a project unsupervised?"). REQUIRED for Person entries. For
      org-type entries (Studio/Agency/Foundry/Publication) it is OPTIONAL -- do NOT
      FAIL/bounce an org for a missing Autonomy field; a seniority/leadership read in
      AI Notes is sufficient (set the field only when a single founder clearly embodies
      the org, e.g. a solo foundry). Reviewers had been inconsistent here; this
      resolves it. Flagged for Jonathan to confirm.

### C. Judgment & honesty
- [ ] **No judgment field contradicts evidence.** Zero-states are valid only where
      evidence does not contradict them (e.g. not "Worked Together: Never" when
      Jonathan's note says "working with him atm" -- that should be empty + a question).
- [ ] **Clip note fully acted on.** Every instruction in the raw Name/clip text is
      done or asked about; stated facts written via `--from-jonathan`.
- [ ] **Body-content check on every migrated/backfill entry: open assets/<id>/clipped.md.**
      If it contains Jonathan's own voice/opinion (a verdict like "Should we work with
      him?", first-person "I/we", a rating, named past engagements with rates) rather
      than the subject's own site copy, that content MUST have been relocated verbatim
      to Notes via `set-notes --relocated-from-body` and any explicit judgment written
      via `--from-jonathan` (e.g. his own "Yes" to working with them maps to Work With?,
      not a left-over Unvetted zero-state). Verify live via the API that Notes is
      non-empty when clipped.md holds his commentary -- do not trust that archiving to
      clipped.md alone was the whole job. FAIL if his commentary sits unread in
      clipped.md while a judgment field still shows a zero-state his own words
      contradict. (Recurring failure, logged repeatedly before this entry: Rafa
      Cobiella, 2026-07-27, "Should we work with him? Yes" left as Work With?: Unvetted,
      Notes empty.)
- [ ] **AI Notes hedged.** Unverified inferences are hedged; only verifiable facts
      (clients, awards, published work) are asserted. Includes a seniority + experience
      read paired with the Autonomy estimate.

### D. Machinery
- [ ] **Source filled** (clip note verbatim, or "Web clipper, <created date>").
- [ ] **Provenance written** for every touched field; nothing below 0.8 confidence
      was written as fact. NOTE (calibration, 2026-06-21): a null `source_url` on
      provenance fields is a KNOWN SYSTEMIC TOOLING GAP (keeper does not yet capture
      per-field source URLs), tracked for a separate keeper.py fix. It is NOT a v1
      gate failure on its own -- record it as a note, do not FAIL/bounce an entry for
      source_url alone. Fail only if `set_by` is wrong or a fact was written below the
      confidence floor.
- [ ] **Borderline fields flagged, not silently guessed.** Any field the AI Notes
      hedge, or that reads 0.8 to 0.9 confidence or doubtful (Type, Capabilities,
      Work Status, Autonomy, employer), carries an unsure flag in provenance
      (`keeper.py unsure` lists them; `fields[F].unsure` is a terse plain reason that
      does not cite where data is stored). FAIL if a hedged field has no flag, or if
      the same doubt is duplicated as an Open Question. Flags are set by the scout only (the scraper
      records doubts in `scraper_doubts` in the feedback file). Do not demand flags
      on fields that are well sourced.
- [ ] **No em-dashes** anywhere written for Jonathan (AI Notes, Open Questions,
      captions, AND body paragraph blocks). NOTE (2026-07-11): keeper.py upload
      hardcodes an em-dash in the paragraph metadata line it appends below each embed
      (line 547: caption + ' -- '). This is a tool-level bug that produces em-dashes in
      Notion body paragraphs regardless of what the scraper wrote. When this bug is
      present, FAIL the entry and instruct the scraper to patch scripts/keeper.py line
      547 (replace ' -- ' with ' · '), commit, then re-run body-reset + upload. The
      bug cannot be fixed by re-running upload alone.
- [ ] **Open Questions** are terse, conditional (never ask for a field that already
      has a non-zero value), and the story nudge applied where due.
- [ ] **Status correct:** reaches Needs Review only after this gate passes; a Revisit
      pass flipped back to Needs Review.

## Feedback channel format (`state/review-feedback/<page-id>.json`)

```json
{
  "page_id": "...",
  "reviewer_version": "v1",
  "reviewed_at": "2026-06-15T14:00:00",
  "verdict": "pass | fail",
  "attempt": 1,
  "checks": [
    {"id": "A.project-diversity", "result": "fail",
     "evidence": "3 of 5 images are Bose, different angles",
     "fix": "capture 3+ distinct projects from rogatty.com archive"},
    {"id": "A.context-shots", "result": "fail",
     "evidence": "site-02 captioned 'Instagram profile' is a website screenshot",
     "fix": "capture a real instagram.com/zrogatty profile screenshot"}
  ],
  "to": "scraper | scout"
}
```
