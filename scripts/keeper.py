#!/usr/bin/env python3
"""keeper.py — thin Notion worker for The Keeper. Stdlib only.

The judgment stays with Claude Code following CLAUDE.md + TAXONOMY.md; this script
only moves data and enforces the hard contract (no Verified, no judgment-field
writes beyond zero-states, provenance write-through).

Usage:
  keeper.py work new|revisit         work list as JSON lines (revisit capped at 10)
  keeper.py work pipeline [--scope ID,ID] [--timeout MIN]
      the self-driving P1 driver's "what's next": JSON buckets (new/needs_scraper/
      needs_review/bounced/at_cap/stalled/in_flight/done) derived from durable state
  keeper.py lease set|clear|list ID [--phase P] [--agent A] [--run-id R]
      per-entry lease (state/pipeline-run/) so ticks never double-spawn; stale = retry
  keeper.py new NAME [JSON] [--source TEXT]   create a New entry (stub for scout/P1)
  keeper.py get PAGE_ID             entry as readable JSON
  keeper.py set PAGE_ID JSON [--source URL]   update fields, e.g. '{"Type":"Person"}'
  keeper.py set PAGE_ID JSON [--unsure @f] [--confidence @f]
      flag borderline fields ({"Field": "reason"}) / record confidence ({"Field": 0.85}, >=0.8)
  keeper.py unsure [--limit N]      list entries whose provenance carries unsure fields
  keeper.py ask PAGE_ID TEXT        set Open Questions, status -> Needs Review
  keeper.py set-notes PAGE_ID TEXT --relocated-from-body
      relocate Jonathan's OWN body commentary into Notes (only sanctioned Notes write)
  keeper.py status PAGE_ID STATUS   set Entry Status (Verified is refused)
  keeper.py stamp-verified          stamp Status Last Verified on newly Verified entries
  keeper.py ingest-decisions [--page ID] [--since HOURS] [--dry-run] [--fixture FILE]
      turn the web Review decision log (Notion page comments) into set_by jonathan provenance
  keeper.py upload PAGE_ID FILE...  upload images: Images property + page-body blocks
  keeper.py log TEXT                append timestamped line to state/browser-log.md
"""
import hashlib, json, mimetypes, os, re, sys, time, urllib.error, urllib.request, uuid
from datetime import date, datetime, timedelta, timezone

# KEEPER_REPO lets tests point provenance, ledgers and the roster at a temp directory.
REPO = os.environ.get('KEEPER_REPO') or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

def load_env():
    env = dict(os.environ)
    path = os.path.join(REPO, '.env')
    if os.path.exists(path):
        for line in open(path):
            if '=' in line and not line.strip().startswith('#'):
                k, v = line.strip().split('=', 1)
                env.setdefault(k, v.strip().strip('"\''))
    return env

ENV = load_env()
# Lesson (2026-11-29): in Claude cloud sessions the Notion key is a proxy-injected network secret
# for api.notion.com, so it is NOT in the environment; the proxy overwrites whatever Authorization
# header we send. Locally and in CI the key comes from .env / GitHub secrets as before. The
# database ID is not a secret, so it defaults to the Companies database.
COMPANIES_DB = '50cacdf6-02f6-4685-942a-55d26caa27a9'
KEY = ENV.get('NOTION_API_KEY') or 'injected-by-proxy'
DB = ENV.get('NOTION_DATABASE_ID') or COMPANIES_DB
H = {'Authorization': f'Bearer {KEY}', 'Notion-Version': '2022-06-28'}

JUDGMENT_ZERO = {'Work With?': 'Unvetted', 'Worked Together': 'Never',
                 'Familiarity': "Don't know them", 'Rating': None}
AGENT_FIELDS = {'Entry Status', 'Open Questions', 'AI Notes'}

def api(path, body=None, method=None):
    method = method or ('PATCH' if body is not None else 'GET')
    # CONTRACT (Jonathan, 2026-12-01): agents never create Notion comments. The web Review and Keeper share one
    # Notion integration, and ingest-decisions trusts comments by that integration's bot id, so a comment made
    # here would be indistinguishable from a decision-log comment from the owner's Review button.
    if method.upper() == 'POST' and path.split('?')[0].strip('/') == 'comments':
        sys.exit('CONTRACT: agents never create Notion comments; decision-log comments come only from the owner\'s Review button.')
    data = json.dumps(body).encode() if body is not None else None
    headers = dict(H, **{'Content-Type': 'application/json'})
    for attempt in range(5):
        req = urllib.request.Request(f'https://api.notion.com/v1/{path}',
                                     headers=headers, data=data, method=method)
        try:
            return json.load(urllib.request.urlopen(req))
        except urllib.error.HTTPError as e:
            if e.code in (409, 429, 500, 502, 503) and attempt < 4:
                time.sleep(2 ** attempt); continue
            sys.exit(f'API error {e.code} on {method} {path}: {e.read().decode()[:400]}')
        except OSError as e:
            # Connection-level failure (ECONNRESET / broken pipe / timeout) from the
            # degraded endpoint. HTTPError is handled above; this catches URLError and raw
            # ConnectionResetError (both OSError subclasses) so a reset retries with backoff
            # instead of killing the agent mid-run. Lesson 2026-07-11: resets on body-reset
            # DELETEs, file-upload creates and status flips wasted 20-min scraper runs;
            # HTTP-code retry alone did not cover connection drops.
            if attempt < 4:
                time.sleep(2 ** attempt); continue
            sys.exit(f'API connection error on {method} {path} after retries: {e}')

def query_all(filt=None):
    rows, cursor = [], None
    while True:
        body = {'page_size': 100}
        if filt: body['filter'] = filt
        if cursor: body['start_cursor'] = cursor
        r = api(f'databases/{DB}/query', body, method='POST')
        rows += r['results']
        if not r.get('has_more'): return rows
        cursor = r['next_cursor']

def plain(prop):
    t = prop['type']; v = prop.get(t)
    if v is None: return None
    if t in ('title', 'rich_text'): return ''.join(x['plain_text'] for x in v) or None
    if t == 'select': return v['name']
    if t == 'multi_select': return [o['name'] for o in v] or None
    if t in ('url', 'email', 'number', 'checkbox'): return v
    if t == 'date': return v['start']
    if t == 'relation': return [x['id'] for x in v] or None
    if t == 'files': return [f.get('name') for f in v] or None
    return None

def entry_dict(row):
    d = {name: plain(p) for name, p in row['properties'].items()}
    return {'page_id': row['id'], **{k: v for k, v in d.items() if v is not None}}

# ---- provenance ----

def prov_path(page_id):
    return os.path.join(REPO, 'state', 'provenance', f'{page_id}.json')

def prov_update(page_id, fields, set_by='agent', source_url=None, unsure=None, confidence=None):
    """Write provenance for each field. The per-field record is REPLACED on every
    write, so a plain re-set drops any earlier `unsure`/`confidence` (a re-research
    replaces the doubt). `unsure` {field: reason} and `confidence` {field: 0..1}
    are stored as fields[F].unsure (string) and fields[F].confidence (number)."""
    unsure, confidence = unsure or {}, confidence or {}
    path = prov_path(page_id)
    rec = json.load(open(path)) if os.path.exists(path) else \
        {'page_id': page_id, 'migrated_at': None, 'fields': {}}
    for name, value in fields.items():
        rec['fields'][name] = {'value': value, 'source_url': source_url,
                               'verified_at': datetime.now().isoformat(timespec='seconds'),
                               'set_by': set_by}
        if name in unsure: rec['fields'][name]['unsure'] = unsure[name]
        if name in confidence: rec['fields'][name]['confidence'] = confidence[name]
    with open(path, 'w') as f:
        json.dump(rec, f, indent=2)

def prov_set_by(page_id, field):
    path = prov_path(page_id)
    if not os.path.exists(path): return None
    return json.load(open(path))['fields'].get(field, {}).get('set_by')

def roster_mirror(page_id, fields):
    """Mirror a metadata write into the git-versioned roster (state/roster/
    designers.jsonl) so the roster stays in parity with Notion and its git history
    IS the change history of the blackbook's metadata. Best-effort: a roster mirror
    must never fail a Notion write that already succeeded. Set KEEPER_NO_MIRROR=1
    during bulk/parallel passes (many concurrent writers would race on the single
    JSONL file); rebuild the roster afterwards with `roster.py sync-all`."""
    if os.environ.get('KEEPER_NO_MIRROR') or ENV.get('KEEPER_NO_MIRROR'):
        return
    try:
        import roster
        roster.mirror_fields(page_id, fields)
    except Exception as e:
        print(f'  (roster mirror skipped: {e})', file=sys.stderr)

# ---- property encoding ----

_schema = None
def schema():
    global _schema
    if _schema is None: _schema = api(f'databases/{DB}')
    return _schema

def chunk_text(text, size=1900):
    """Split text into pieces of at most `size` UTF-16 units (what Notion counts against its 2000 limit)
    without ever cutting a character in two; an emoji is 2 units and moves whole to the next piece."""
    out, cur, n = [], [], 0
    for ch in text:
        w = 2 if ord(ch) > 0xFFFF else 1
        if n + w > size:
            out.append(''.join(cur)); cur, n = [], 0
        cur.append(ch); n += w
    if cur: out.append(''.join(cur))
    return out

def encode(field, value):
    t = schema()['properties'][field]['type']
    if value is None:
        # explicit clear: emit the type-appropriate empty so Notion accepts it
        # (a bare Python None becomes an invalid property payload and 400s)
        if t == 'select': return {'select': None}
        if t in ('url', 'email', 'number', 'date'): return {t: None}
        if t == 'rich_text': return {'rich_text': []}
        if t == 'multi_select': return {'multi_select': []}
        if t == 'relation': return {'relation': []}
        return None
    if t == 'select': return {'select': {'name': value}}
    if t == 'multi_select': return {'multi_select': [{'name': v} for v in value]}
    if t in ('url', 'email', 'number'): return {t: value}
    if t == 'rich_text':
        # Notion caps one rich_text item at 2000 characters; longer text must be several items
        # (the web Review writeback wrote a long Revisit note and hit this, 2026-12-01).
        return {'rich_text': [{'text': {'content': piece}} for piece in chunk_text(value)]}
    if t == 'title': return {'title': [{'text': {'content': value}}]}
    if t == 'date': return {'date': {'start': value}}
    if t == 'relation': return {'relation': [{'id': v} for v in value]}
    sys.exit(f'cannot encode property type {t} ({field})')

# ---- contract guards ----

# Per page: None when the web Review decision log was ingested this run, else the reason it was not.
# A page absent from the dict means ingest was never attempted, which is also a refusal.
_INGEST = {}

def contract_fields():
    """Every property the owner-only web Review writeback may write (blackbook/writeback-contract.json)."""
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'blackbook', 'writeback-contract.json')
    with open(path) as f: c = json.load(f)
    return set(c['editable_fields']) | set(c['owner_properties']) | set(c['judgment_fields'])

def ingest_gate(page_id, fields):
    """FAIL CLOSED (QA, 2026-12-01), but only once a web write integration is registered (a non-empty
    writeback_bot_ids in the contract, or the env override); with none, no decision can exist and agents
    work as before. The web Review can set fields at any moment and keeper only learns of it by
    ingesting the page's decision log. If that could not run (KEEPER_NO_INGEST,
    a 403 on comments, any error) we cannot tell whether Jonathan just set a field, so agent writes to
    ANY contract field are refused for that page. Fields outside the contract (Images, AI Notes, Source,
    links to nothing he can edit in Review, ...) are unaffected."""
    if not trusted_bot_ids(): return  # no web write integration is registered: no decision can exist
    reason = _INGEST.get(page_id, 'decision ingest has not run for this page')
    if reason is None: return
    blocked = sorted(f for f in fields if f in contract_fields())
    if blocked:
        sys.exit(f'CONTRACT: cannot confirm what Jonathan set in the web Review for {page_id} ({reason}); '
                 f'refusing writes to {blocked}. Give the Notion key Read comments, unset KEEPER_NO_INGEST, '
                 'then retry.')

def guard(page_id, fields):
    ingest_gate(page_id, fields)
    for f, v in fields.items():
        if f == 'Notes':
            sys.exit("CONTRACT: Notes is Jonathan's — never write it.")
        if f == 'Entry Status' and v == 'Verified':
            sys.exit('CONTRACT: only Jonathan sets Verified.')
        if f in JUDGMENT_ZERO and v != JUDGMENT_ZERO[f]:
            if v is None and prov_set_by(page_id, f) not in ('jonathan', None):
                pass
            else:
                sys.exit(f'CONTRACT: {f} is a judgment field — agent may only set its zero-state or clear an agent-written zero-state (pass null).')
        if prov_set_by(page_id, f) == 'jonathan' and f not in AGENT_FIELDS:
            sys.exit(f'CONTRACT: {f} is set_by jonathan — propose via Open Questions instead.')

# ---- commands ----

def cmd_work(kind, limit=10, offset=0, oq_filter=None):
    """oq_filter: 'feedback' = only entries with a non-empty Open Questions
    (Jonathan's review notes or pending agent questions); 'empty' = only
    entries with empty Open Questions (the Phase-0 migration backlog parked in
    Revisit awaiting first enrichment). None = all. limit<0 means no cap (--all).
    The Revisit population is two distinct jobs (his targeted re-enrichments vs the
    raw migration backlog); the filters let a session work one without the other."""
    if kind == 'new':
        rows = [r for r in query_all()
                if (r['properties']['Entry Status']['select'] or {}).get('name') in (None, 'New')]
    elif kind == 'revisit':
        rows = [r for r in query_all({'property': 'Entry Status', 'select': {'equals': 'Revisit'}})]
        rows.sort(key=lambda r: (r['properties']['Status Last Verified']['date'] or {}).get('start', ''))
        if oq_filter:
            def has_oq(r):
                return bool(''.join(t['plain_text'] for t in r['properties']['Open Questions']['rich_text']).strip())
            rows = [r for r in rows if (has_oq(r) if oq_filter == 'feedback' else not has_oq(r))]
    else:
        sys.exit('work new|revisit')
    total = len(rows)
    if kind == 'revisit':
        rows = rows[offset:] if limit < 0 else rows[offset:offset + limit]
    for r in rows:
        print(json.dumps(entry_dict(r), ensure_ascii=False))
    shown = f'{offset}-{offset + len(rows)} of {total}' if kind == 'revisit' else str(len(rows))
    print(f'-- {len(rows)} entries ({shown})', file=sys.stderr)

# ---- pipeline state (the self-driving driver's single source of "what's next") ----
#
# The /process-new orchestrator must NOT drive on subagent completion notifications
# (they arrive mislabeled, or not at all, and a passive "I'll wait" stalls the whole
# run until a human pokes it — Jonathan, 2026-06-18). Instead it ticks: each wake it
# asks THIS command "what is the next action for every in-flight entry?" and acts on
# durable state — Notion status + provenance (did the scout fill metadata) + the
# assets/<id>/manifest.json (did the scraper materialise work) + review-feedback
# (the gate verdict). Notifications become a mere "maybe wake now" hint; state is truth.
#
# A per-entry LEASE (state/pipeline-run/<id>.json) is the mutex + self-heal: an entry
# with a FRESH lease is in_flight (skip, don't double-spawn); a STALE lease (older than
# the timeout, i.e. the agent died mid-flight) drops the entry back into an actionable
# bucket so the next tick retries it. This is what makes the loop safe to run unattended
# in the cloud (overlapping cron ticks can't grab the same entry) and self-healing.

LEASE_DIR = os.path.join(REPO, 'state', 'pipeline-run')
LEASE_TIMEOUT_MIN = int(ENV.get('KEEPER_LEASE_TIMEOUT_MIN', '30'))  # > longest agent runtime (~25m)

def lease_path(page_id):
    return os.path.join(LEASE_DIR, f'{page_id}.json')

def read_lease(page_id):
    p = lease_path(page_id)
    if not os.path.exists(p): return None
    try: return json.load(open(p))
    except Exception: return None

def lease_is_fresh(lease, timeout_min=LEASE_TIMEOUT_MIN):
    if not lease: return False
    started = lease.get('started_at')
    if not started: return False
    try: dt = datetime.fromisoformat(started)
    except Exception: return False
    return (datetime.now() - dt).total_seconds() <= timeout_min * 60

def manifest_exists(page_id):
    return os.path.exists(os.path.join(REPO, 'assets', page_id, 'manifest.json'))

def read_feedback(page_id):
    p = os.path.join(REPO, 'state', 'review-feedback', f'{page_id}.json')
    if not os.path.exists(p): return None
    try: return json.load(open(p))
    except Exception: return None

def scraper_ready(row):
    """True once the scout has given the scraper what it needs to capture ON-capability
    work: a Type and at least one Capability (the work-matching key) on the LIVE entry.
    Checking the live row, not provenance, is deliberate — older/migrated entries carry
    Capabilities in Notion without a provenance line, and an entry with AI Notes but no
    Capabilities is an INCOMPLETE scout (no capability to match work to), which must go
    back to the scout, not waste a scraper run (Jonathan, 2026-06-18 backlog spot-check)."""
    props = row['properties']
    return bool(plain(props.get('Type')) and plain(props.get('Capabilities')))

def cmd_pipeline(scope=None, timeout_min=LEASE_TIMEOUT_MIN):
    """Emit, as JSON buckets, the next action for every entry in the P1 loop. The
    driver acts on the actionable buckets (new/needs_scraper/needs_review/bounced/
    at_cap/stalled) and stops when they are all empty. `scope` (list of page-ids)
    restricts the report to the entries a given run owns."""
    scope_set = set(scope) if scope else None
    buckets = {k: [] for k in ('new', 'needs_scraper', 'needs_review', 'bounced',
                               'at_cap', 'stalled', 'in_flight', 'done')}
    for r in query_all():
        pid = r['id']
        if scope_set and pid not in scope_set: continue
        status = (r['properties']['Entry Status']['select'] or {}).get('name')
        item = {'page_id': pid, 'name': plain(r['properties'].get('Name')) or ''}
        if status in (None, 'New'):
            buckets['new'].append(item); continue
        if status == 'Needs Review':
            buckets['done'].append(item); continue
        if status != 'Enriching':
            continue  # Verified / Revisit / Rejected are not part of the P1 loop
        # An entry an agent is actively working (fresh lease) is skipped: do not double-spawn.
        lease = read_lease(pid)
        if lease_is_fresh(lease, timeout_min):
            item['phase'] = lease.get('phase')
            buckets['in_flight'].append(item); continue
        fb = read_feedback(pid)
        if fb and fb.get('verdict') == 'fail':
            item['attempt'] = fb.get('attempt', 1)
            item['to'] = fb.get('to', 'scraper')
            (buckets['at_cap'] if item['attempt'] >= 2 else buckets['bounced']).append(item)
            continue
        if manifest_exists(pid):
            buckets['needs_review'].append(item)      # scraper done, awaiting the gate
        elif scraper_ready(r):
            buckets['needs_scraper'].append(item)      # scout done, no work captured yet
        else:
            buckets['stalled'].append(item)            # incomplete/dead scout, no live lease -> (re)scout
    print(json.dumps(buckets, ensure_ascii=False, indent=2))
    counts = {k: len(v) for k, v in buckets.items()}
    actionable = sum(counts[k] for k in ('new', 'needs_scraper', 'needs_review',
                                         'bounced', 'at_cap', 'stalled'))
    print(f'-- pipeline {counts} | actionable={actionable}', file=sys.stderr)

def cmd_lease(action, page_id, phase=None, agent=None, run_id=None):
    """Per-entry lease so the driver (and overlapping cloud ticks) never double-spawn.
    `set` stamps started_at=now; `clear` removes it; `list` dumps all live leases."""
    if action == 'set':
        os.makedirs(LEASE_DIR, exist_ok=True)
        rec = {'page_id': page_id, 'phase': phase, 'agent': agent, 'run_id': run_id,
               'started_at': datetime.now().isoformat(timespec='seconds')}
        with open(lease_path(page_id), 'w') as f:
            json.dump(rec, f, indent=2)
        print(json.dumps(rec, ensure_ascii=False))
    elif action == 'clear':
        p = lease_path(page_id)
        if os.path.exists(p): os.remove(p)
        print(f'lease cleared: {page_id}')
    elif action == 'list':
        if not os.path.isdir(LEASE_DIR): return
        for fn in sorted(os.listdir(LEASE_DIR)):
            if fn.endswith('.json'):
                lease = json.load(open(os.path.join(LEASE_DIR, fn)))
                lease['fresh'] = lease_is_fresh(lease)
                print(json.dumps(lease, ensure_ascii=False))
    else:
        sys.exit('lease set|clear|list')

def cmd_get(page_id):
    auto_ingest(page_id)
    out = entry_dict(api(f'pages/{page_id}'))
    # What Jonathan told the web Review that has no Notion field of its own: free-text answers (fold them
    # into AI Notes, hedged and dated) and links he answered None for (do NOT search or ask again).
    path = prov_path(page_id)
    if os.path.exists(path):
        rec = json.load(open(path))
        if rec.get('answers'): out['_jonathan_answers'] = rec['answers']
        none = [f for f, v in rec.get('fields', {}).items() if v.get('confirmed_none')]
        if none: out['_confirmed_none'] = none
    print(json.dumps(out, indent=2, ensure_ascii=False))

def archive_raw(page_id, label, text):
    d = os.path.join(REPO, 'assets', page_id)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, 'clipped.md'), 'a') as f:
        f.write(f'# {label} ({datetime.now().isoformat(timespec="seconds")})\n\n{text}\n\n')

def _parse_flag_map(raw, label, fields, kind):
    """Validate an --unsure / --confidence JSON map against the fields being set."""
    if raw is None: return {}
    try: m = json.loads(raw)
    except ValueError as e: sys.exit(f'--{label}: malformed JSON ({e})')
    if not isinstance(m, dict): sys.exit(f'--{label} must be a JSON object {{"Field": value}}')
    for k, v in m.items():
        if k not in fields:
            sys.exit(f'--{label}: "{k}" is not one of the fields being set in this call {list(fields)}')
        if kind == 'str':
            if not isinstance(v, str) or not v.strip():
                sys.exit(f'--{label}: reason for "{k}" must be a non-empty string')
            if '\u2014' in v:
                sys.exit(f'--{label}: no em-dashes in the reason for "{k}"')
        else:
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= 1:
                sys.exit(f'--confidence: "{k}" must be a number from 0 to 1, got {v!r}')
            if v < 0.8:
                sys.exit(f'--confidence: "{k}" is {v}, below the 0.8 confidence floor. '
                         'Leave the field empty (factual) or ask, do not write it.')
    return m

def cmd_set(page_id, payload, source_url=None, from_jonathan=False, unsure=None, confidence=None):
    """Update fields with contract guards and provenance.

    --unsure @file|-      JSON {"Field": "short reason"}: flag a field you wrote but
        are unsure about (0.8 to 0.9 confidence, or a real doubt). Stored as
        fields[F].unsure; the web app's approve prompt asks Jonathan to confirm it.
        Reason style: Jonathan's plain voice, state the fact and the doubt, never
        where data is stored. Example: "Mostly web work, some brand. Web design or
        Identity systems?". Do NOT also file it as an Open Question (duplicate).
    --confidence @file|-  JSON {"Field": 0.85}: stored as fields[F].confidence.
        Below 0.8 is REFUSED: the confidence floor says leave the field empty or ask.
    Keys of both maps must be among the fields set in this call. A later plain set
    of the same field WITHOUT --unsure clears the flag (provenance is replaced per
    write), because a re-research replaces the doubt. Payloads via @file or stdin
    only (argv braces/newlines trip the harness guards). Not for --from-jonathan."""
    fields = json.loads(payload)
    unsure = _parse_flag_map(unsure, 'unsure', fields, 'str')
    confidence = _parse_flag_map(confidence, 'confidence', fields, 'num')
    if from_jonathan and (unsure or confidence):
        sys.exit('--unsure/--confidence are for agent writes; Jonathan-stated values are not doubted.')
    if from_jonathan:
        # values Jonathan stated himself (clip note / chat): set_by jonathan,
        # judgment fields allowed. Notes and Verified stay forbidden.
        auto_ingest(page_id)
        ingest_gate(page_id, fields)
        for f, v in fields.items():
            if f == 'Notes': sys.exit("CONTRACT: Notes is Jonathan's page-side field; his note text belongs in Source.")
            if f == 'Entry Status': sys.exit('CONTRACT: status flows stay agent-managed; he flips Verified in Notion.')
    else:
        auto_ingest(page_id)
        guard(page_id, fields)
    if 'Name' in fields:
        # mechanical guarantee: the raw title (Jonathan's clip notes live there)
        # is archived verbatim BEFORE it can be overwritten
        live = plain(api(f'pages/{page_id}')['properties']['Name'])
        if live and live.strip() != fields['Name'].strip():
            archive_raw(page_id, 'Raw Name before overwrite', live)
    api(f'pages/{page_id}', {'properties': {f: encode(f, v) for f, v in fields.items()}})
    prov_update(page_id, fields, set_by='jonathan' if from_jonathan else 'agent',
                source_url=source_url, unsure=unsure, confidence=confidence)
    roster_mirror(page_id, fields)
    print(f'set {list(fields)} on {page_id} ({"jonathan-stated" if from_jonathan else "agent"})')

def cmd_new(name, payload='{}', source=None):
    """Create a New entry in the Companies DB and return its page id.

    The only sanctioned creation path through the contract: scout/intake hands in
    a Name (+ optional factual fields as JSON: Country, Website, Instagram, LinkedIn,
    Email, AI Notes...) and how it was found (--source). Entry Status is forced to
    New, so the next P1 pass enriches it (zero-states + capabilities land there, not
    here — a New stub is allowed to be sparse). Judgment fields are refused via the
    same guard as cmd_set; provenance is set_by agent; the roster mirror keeps parity.
    Never sets Verified, never writes Notes."""
    fields = json.loads(payload) if isinstance(payload, str) else dict(payload)
    fields['Entry Status'] = 'New'
    if source is not None:
        fields['Source'] = source
    for f, v in fields.items():
        if f == 'Notes': sys.exit("CONTRACT: Notes is Jonathan's — never write it.")
        if f == 'Entry Status' and v == 'Verified': sys.exit('CONTRACT: only Jonathan sets Verified.')
        if f in JUDGMENT_ZERO and v != JUDGMENT_ZERO[f]:
            sys.exit(f'CONTRACT: {f} is a judgment field — set its zero-state or leave it.')
    props = {'Name': encode('Name', name)}
    props.update({f: encode(f, v) for f, v in fields.items()})
    page = api('pages', {'parent': {'database_id': DB}, 'properties': props}, method='POST')
    pid = page['id']
    prov_update(pid, {'Name': name, **fields}, set_by='agent', source_url=source)
    roster_mirror(pid, {'Name': name, **fields})
    print(f'created {pid} — {name} (New)')
    return pid

def cmd_ask(page_id, text, keep_status=False):
    # In the single-pass P1, asking questions WAS the last step, so ask flips to
    # Needs Review. In the split pipeline the scout files questions EARLY and must
    # stay in Enriching (Needs Review is earned only after scraper + reviewer);
    # --keep-status records the Open Questions without advancing the status.
    # (Lesson 2026-07-11: scouts filing an Open Question were auto-dragged into
    # Jonathan's review inbox imageless, before the gate. Fix the tool, not each run.)
    auto_ingest(page_id)
    ingest_gate(page_id, {'Open Questions': 1, **({} if keep_status else {'Entry Status': 1})})
    props = {'Open Questions': encode('Open Questions', text)}
    prov = {'Open Questions': text}
    if not keep_status:
        props['Entry Status'] = encode('Entry Status', 'Needs Review')
        prov['Entry Status'] = 'Needs Review'
    api(f'pages/{page_id}', {'properties': props})
    prov_update(page_id, prov)
    roster_mirror(page_id, prov)
    print(f'asked on {page_id}' + (' (status kept)' if keep_status else ''))

def cmd_status(page_id, status):
    auto_ingest(page_id)
    guard(page_id, {'Entry Status': status})
    api(f'pages/{page_id}', {'properties': {'Entry Status': encode('Entry Status', status)}})
    prov_update(page_id, {'Entry Status': status})
    roster_mirror(page_id, {'Entry Status': status})
    print(f'{page_id} -> {status}')

def _fit_for_upload(path, force_kb=None):
    """When KEEPER_FIT_UPLOAD=<maxKB> is set (or force_kb is passed), downscale an
    oversized image to fit a transport limit before upload (a workaround for a degraded
    network that resets on large POST bodies; lesson 2026-07-11: Notion's file-send
    endpoint reset on bodies over ~1 MB from a degraded sandbox while small files and the
    JSON API worked fine). Returns a path to upload (a downscaled temp copy, or the
    original). Default off, so healthy runs keep full-res; upload_file also calls this
    with force_kb to self-heal a reset. Uses sips (macOS); no-op if sips is absent.
    Dimension ladder extended to 800/600 (2026-07-11: some high-res JPEGs stay over
    950KB even at 1000px; going lower ensures the cap is actually honoured)."""
    maxkb = force_kb if force_kb is not None else int(os.environ.get('KEEPER_FIT_UPLOAD', '0') or '0')
    if maxkb <= 0:
        return path
    if os.path.getsize(path) <= maxkb * 1024:
        return path
    import shutil, subprocess, tempfile
    if not shutil.which('sips'):
        return path
    ext = os.path.splitext(path)[1].lower()
    tmp = tempfile.NamedTemporaryFile(suffix='.jpg' if ext in ('.png', '.webp') else ext, delete=False)
    tmp.close()
    shutil.copyfile(path, tmp.name)
    # PNG/WebP screenshots re-encode to JPEG (much smaller); step dimensions down until it fits.
    if ext in ('.png', '.webp'):
        subprocess.run(['sips', '-s', 'format', 'jpeg', tmp.name], capture_output=True)
    for dim in (2000, 1600, 1200, 1000, 800, 600):
        subprocess.run(['sips', '-Z', str(dim), '-s', 'formatOptions', '78', tmp.name], capture_output=True)
        if os.path.getsize(tmp.name) <= maxkb * 1024:
            break
    return tmp.name

def upload_file(path, _force_kb=None, _reset_retries=3):
    orig_stem = os.path.splitext(os.path.basename(path))[0]
    send_path = _fit_for_upload(path, force_kb=_force_kb)
    name = orig_stem + os.path.splitext(send_path)[1]  # keep clean name, actual (possibly re-encoded) extension
    ctype = mimetypes.guess_type(name)[0] or 'application/octet-stream'
    size = os.path.getsize(send_path)
    if size > 20 * 1024 * 1024:
        sys.exit(f'{name} is {size//1024//1024} MB > 20 MB single-part limit — compress or use a thumbnail.')
    fu = api('file_uploads', {'filename': name, 'content_type': ctype}, method='POST')
    boundary = uuid.uuid4().hex
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
            f'filename="{name}"\r\nContent-Type: {ctype}\r\n\r\n').encode() \
        + open(send_path, 'rb').read() + f'\r\n--{boundary}--\r\n'.encode()
    req = urllib.request.Request(
        f'https://api.notion.com/v1/file_uploads/{fu["id"]}/send',
        headers=dict(H, **{'Content-Type': f'multipart/form-data; boundary={boundary}'}),
        data=body, method='POST')
    try:
        # Timeout of 120s guards against a hung connection (lesson 2026-07-11b:
        # default timeout=None caused a 17+ min hang when Notion's upload endpoint
        # stalled mid-transfer; the process showed 0% CPU for the full 17 min).
        json.load(urllib.request.urlopen(req, timeout=120))
    except OSError as e:
        # The degraded Notion file endpoint resets on large POST bodies (ECONNRESET)
        # or hangs and times out. Two-stage recovery:
        #   Stage 1: if file was not yet capped, retry downscaled (size-related reset).
        #   Stage 2: if already capped (or size was fine), retry with backoff for
        #     transient resets/timeouts; the network can reset even on small files.
        #   Both stages must be tried before giving up.
        if _force_kb is None and send_path == path:
            return upload_file(path, _force_kb=950, _reset_retries=_reset_retries)
        if _reset_retries > 0:
            wait = 2 ** (3 - _reset_retries + 1)
            print(f'  upload error on {name} ({size//1024}KB): {e} -- retrying in {wait}s ({_reset_retries} left)...', flush=True)
            time.sleep(wait)
            return upload_file(path, _force_kb=_force_kb, _reset_retries=_reset_retries - 1)
        raise
    return fu['id'], name

def block_text(b):
    v = b.get(b['type'], {})
    return ''.join(t.get('plain_text', '') for t in v.get('rich_text', []))

def cmd_body_reset(page_id):
    """Archive page-body text to assets/<id>/clipped.md, then delete all blocks.
    P1-only: for raw clipped entries before the agent builds the Work section."""
    blocks, cursor = [], None
    while True:
        q = f'blocks/{page_id}/children?page_size=100' + (f'&start_cursor={cursor}' if cursor else '')
        r = api(q)
        blocks += r['results']
        if not r.get('has_more'): break
        cursor = r['next_cursor']
    os.makedirs(os.path.join(REPO, 'assets', page_id), exist_ok=True)
    texts = [t for t in (block_text(b) for b in blocks) if t.strip()]
    if texts:
        with open(os.path.join(REPO, 'assets', page_id, 'clipped.md'), 'a') as f:
            f.write(f'# Archived page body ({date.today()})\n\n' + '\n\n'.join(texts) + '\n')
    for b in blocks:
        api(f'blocks/{b["id"]}', method='DELETE')
        time.sleep(0.2)
    print(f'body reset: {len(blocks)} blocks removed, {len(texts)} text blocks archived')

def cmd_upload(page_id, asset_dir):
    """Build the agent-owned Work section from asset_dir/manifest.json:
    heading, then each work item in manifest order, divider. Replaces Images property.

    Manifest entries are typed (default 'image'):
    - image:    {file, source_url, caption?, link?}  -> uploaded file image block
    - embed:    {type:'embed', url, caption?}        -> Notion embed (SoundCloud,
                Spotify, Bandcamp, Vimeo, YouTube, NTS...) for audio/video work
    - bookmark: {type:'bookmark', url, caption?}     -> rich link preview for
                writing/articles/case studies
    Non-image work (sound designers, videographers, writers, strategists) lives as
    embed/bookmark entries so their actual output is in the portfolio, not just stills."""
    manifest_all = json.load(open(os.path.join(asset_dir, 'manifest.json')))
    # Skip rejected tombstones -- never re-propose what Jonathan removed
    manifest = [e for e in manifest_all if not e.get('rejected')]
    def cap_rt(entry, suffix_link=None):
        rt = []
        if entry.get('caption'):
            rt.append({'text': {'content': entry['caption'] + (' · ' if suffix_link else '')}})
        if suffix_link:
            rt.append({'text': {'content': suffix_link.split('//')[-1].split('/')[0],
                                'link': {'url': suffix_link}}})
        return rt
    # upload file-backed entries (images + self-hosted video files <=20MB)
    img_entries = [e for e in manifest if e.get('type', 'image') == 'image' and not e.get('rejected')]
    file_entries = [e for e in manifest if e.get('type', 'image') in ('image', 'video') and not e.get('rejected')]
    uploads = [(upload_file(os.path.join(asset_dir, e['file'])), e) for e in file_entries]
    api(f'pages/{page_id}', {'properties': {'Images': {'files': [
        {'type': 'file_upload', 'file_upload': {'id': fid}, 'name': name}
        for (fid, name), e in uploads if e.get('type', 'image') == 'image']}}})
    fid_by_file = {e['file']: (fid, name) for (fid, name), e in uploads}
    blocks = [{'type': 'heading_2', 'heading_2': {'rich_text': [{'text': {'content': 'Work'}}]}}]
    for entry in (e for e in manifest if not e.get('rejected')):
        kind = entry.get('type', 'image')
        if kind in ('embed', 'bookmark'):
            blocks.append({'type': kind, kind: {'url': entry['url'],
                           'caption': cap_rt(entry)}})
            # Auditable metadata line BELOW the embed: project name + source link,
            # so the page itself records what each video/link is (embed captions are
            # faint and lost on re-reads; this survives and aids revisits months later).
            meta = [{'text': {'content': (entry.get('caption') or 'Work') + ' · '},
                     'annotations': {'bold': True}}]
            link = entry.get('link') or entry['url']
            meta.append({'text': {'content': link.split('//')[-1].split('/')[0],
                                  'link': {'url': link}}})
            if entry.get('link') and entry.get('link') != entry['url']:
                meta.append({'text': {'content': ' · video', 'link': {'url': entry['url']}}})
            blocks.append({'type': 'paragraph', 'paragraph': {'rich_text': meta}})
        elif kind == 'video':
            fid, name = fid_by_file[entry['file']]
            blocks.append({'type': 'video', 'video': {'type': 'file_upload',
                           'file_upload': {'id': fid},
                           'caption': cap_rt(entry, entry.get('link') or entry.get('source_url'))}})
        else:
            fid, name = fid_by_file[entry['file']]
            blocks.append({'type': 'image', 'image': {'type': 'file_upload',
                           'file_upload': {'id': fid},
                           'caption': cap_rt(entry, entry.get('link') or entry.get('source_url'))}})
    blocks.append({'type': 'divider', 'divider': {}})
    api(f'blocks/{page_id}/children', {'children': blocks})
    prov_update(page_id, {'Images': [e['file'] for e in img_entries]})
    n_embed = sum(1 for e in manifest if e.get('type') in ('embed', 'bookmark'))
    n_video = sum(1 for e in manifest if e.get('type') == 'video')
    print(f'uploaded {len(img_entries)} images + {n_video} videos + {n_embed} embeds/bookmarks to {page_id}')

def cmd_stamp_verified():
    """Stamp Status Last Verified on entries Jonathan has marked Verified.

    Jonathan's review IS the verification event. When he sets Entry Status =
    Verified, the facts are confirmed as of that moment, so Status Last Verified
    should record it. We only stamp entries where the date is still EMPTY (P2
    owns later bumps), and we use the page's last_edited_time as the accurate
    proxy for WHEN he verified. Run this as a cheap routine/session step.
    Backfill/P1 must leave Status Last Verified empty until this runs."""
    rows = query_all({'property': 'Entry Status', 'select': {'equals': 'Verified'}})
    stamped = 0
    for r in rows:
        if (r['properties']['Status Last Verified']['date'] or {}).get('start'):
            continue
        when = r['last_edited_time'][:10]
        api(f'pages/{r["id"]}', {'properties': {'Status Last Verified': encode('Status Last Verified', when)}})
        prov_update(r['id'], {'Status Last Verified': when}, set_by='jonathan')
        stamped += 1
        print(f'  stamped {r["id"]} -> {when}')
        time.sleep(0.35)
    print(f'stamp-verified: {stamped} newly stamped of {len(rows)} Verified')

# ---- web Review decision log (owner writeback, SPEC stage 3) ----
#
# The Blackbook web app (owner-only Review) writes Notion itself and logs every decision as ONE page
# comment `BBWB1 {json}` (and one per undo), authored by its own integration. Vercel cannot commit to
# git, so provenance lives HERE: ingest turns those comments into set_by jonathan provenance, so the
# values he set with a button are locked from agents exactly like values he typed in Notion.
DECISION_PREFIX = 'BBWB1 '
DECISIONS_DIR = os.path.join(REPO, 'state', 'decisions')

def contract_bot_ids():
    """The web write integration's bot ids, COMMITTED in blackbook/writeback-contract.json (not secret).
    The web server refuses BLACKBOOK_WRITEBACK=1 unless its own bot id is listed, so while this is empty
    no writeback can have happened."""
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'blackbook', 'writeback-contract.json')
    with open(path) as f: return list(json.load(f).get('writeback_bot_ids') or [])

def norm_bot_id(x):
    """Bot ids compare lowercase with dashes stripped, the same rule as the web (normaliseId), because Notion
    returns dashed uuids and people paste them either way."""
    return str(x).strip().lower().replace('-', '')

def trusted_bot_ids(extra=None):
    """Ids of the web app's write integration: the committed list plus the optional env override
    BLACKBOOK_WRITEBACK_BOT_IDS. The COMMITTED list (blackbook/writeback-contract.json) is the source of truth:
    the web app trusts only that list and has no env override; the keeper override exists for tests and
    local runs and must never be used to trust an id the web would refuse. Only comments authored by these are believed: anyone with page access
    can add a comment, so an unlisted author is ignored (forged log)."""
    raw = (ENV.get('BLACKBOOK_WRITEBACK_BOT_IDS') or os.environ.get('BLACKBOOK_WRITEBACK_BOT_IDS') or '')
    ids = {norm_bot_id(x) for x in raw.split(',') if x.strip()} | {norm_bot_id(x) for x in contract_bot_ids()}
    if extra: ids |= {norm_bot_id(x) for x in extra}
    return ids

def decode_decision_log(comments, bots):
    """(decisions in log order, set of undone decision ids) from page comments."""
    decisions, undone = [], set()
    for c in comments:
        if norm_bot_id((c.get('created_by') or {}).get('id') or '') not in {norm_bot_id(b) for b in bots}: continue
        raw = ''.join(x.get('plain_text', '') for x in c.get('rich_text', []))
        if not raw.startswith(DECISION_PREFIX): continue
        try: rec = json.loads(raw[len(DECISION_PREFIX):])
        except ValueError: continue
        if not isinstance(rec, dict) or rec.get('v') != 1 or not rec.get('decisionId'): continue
        if rec.get('kind') == 'undo': undone.add(rec['decisionId'])
        elif rec.get('kind') == 'decision': decisions.append(rec)
    return decisions, undone

def _norm(v):
    if isinstance(v, list): return json.dumps(sorted(v)) if v else ''
    return (v or '').strip() if isinstance(v, str) or v is None else v

_URL_RE = re.compile(r'^(https?)://([^/?#]+)(.*)$', re.I | re.S)

def url_equivalent(a, b):
    """Same link: scheme and host ignore case, a bare origin may carry a trailing slash. Nothing else is
    loosened. Mirrors urlEquivalent in web/src/lib/live/review-schema.ts. Lesson (2026-12-01): the web card once
    re-spelled stored links (URL.href adds a slash), so equal links compared unequal and a confirmation was lost."""
    def canon(v):
        v = (v or '').strip()
        m = _URL_RE.match(v)
        if not m: return v
        return f'{m.group(1).lower()}://{m.group(2).lower()}{"" if m.group(3) == "/" else m.group(3)}'
    return canon(a) == canon(b)

def same_value(a, b):
    """Empty (None, '', []) equals empty; lists compare as sets; links compare as url_equivalent; mirrors the
    web app's sameValue."""
    if isinstance(a, str) and isinstance(b, str) and _URL_RE.match(a.strip()) and _URL_RE.match(b.strip()):
        return url_equivalent(a, b)
    return _norm(a) == _norm(b)

def notes_landed(n, live_notes):
    """The web app appended its signed line to Notes: the Notes text it was planned against (hash and UTF-8
    byte length, the log never stores the line) is still an exact prefix and something follows it."""
    b, before = (live_notes or '').encode('utf-8'), n['before']
    return len(b) > before['bytes'] and hashlib.sha256(b[:before['bytes']]).hexdigest()[:16] == before['hash']

def ledger_path(page_id):
    return os.path.join(DECISIONS_DIR, f'{page_id}.json')

def read_ledger(page_id):
    p = ledger_path(page_id)
    if not os.path.exists(p): return {'page_id': page_id, 'decisions': {}}
    with open(p) as f: return json.load(f)

def write_ledger(page_id, ledger):
    os.makedirs(DECISIONS_DIR, exist_ok=True)
    with open(ledger_path(page_id), 'w') as f:
        json.dump(ledger, f, indent=2, ensure_ascii=False)

def _prov_rec(page_id):
    path = prov_path(page_id)
    if not os.path.exists(path): return {'page_id': page_id, 'migrated_at': None, 'fields': {}}
    with open(path) as f: return json.load(f)

def _prov_save(page_id, rec):
    os.makedirs(os.path.dirname(prov_path(page_id)), exist_ok=True)
    with open(prov_path(page_id), 'w') as f:
        json.dump(rec, f, indent=2)

def _notes_prov(rec, live, at, did):
    """Provenance for a Notes append. Kept apart from the reversible snapshot on purpose (2026-12-01 review):
    web Undo restores fields but never removes the signed Notes line, so rolling Notes provenance back with
    them (or skipping it when the undo arrives in the same run) would leave a live line with no record."""
    rec['fields']['Notes'] = {'value': live.get('Notes'), 'source_url': None, 'verified_at': at,
                              'set_by': 'jonathan', 'decision_id': did}

def ingest_page(page_id, comments, live, bots, dry_run=False):
    """Reconcile one page's decision log with provenance. `live` is the page as a plain dict
    ({property: value}). Returns a list of human-readable actions (also printed).

    Lessons built in (2026-12-01):
    - Reconcile against LIVE values. A decision is logged BEFORE its Notion write, so a record whose
      write failed must lock nothing. Only fields whose live value still equals the logged `after`
      become set_by jonathan.
    - Idempotent per decision id via the ledger (state/decisions/<page>.json), which also keeps the
      provenance each decision REPLACED so an undo restores it exactly.
    - Order matters: an undo seen with its decision in the same run means the decision is never applied.
    - Rollback is the web app's Undo only (owner-only). Keeper has NO revert command on purpose: it
      would write judgment fields unguarded, and keeper.py is a standing unattended allow for agents.
    - Only comments by trusted bot ids count (decode_decision_log). Undo never touches Notes: the
      web app's Notes append is append-only and the signed line stays."""
    decisions, undone = decode_decision_log(comments, bots)
    ledger = read_ledger(page_id)
    rec = _prov_rec(page_id)
    actions, changed, prov_dirty = [], False, False
    for d in decisions:
        did = d['decisionId']
        known = ledger['decisions'].get(did)
        if did in undone:
            if known and not known.get('undone'):
                for f, prior in known.get('prior', {}).items():
                    if f == 'Notes': continue  # the signed line outlives Undo, so its provenance does too
                    if prior is None: rec['fields'].pop(f, None)
                    else: rec['fields'][f] = prior
                rec['answers'] = [a for a in rec.get('answers', []) if a.get('decision_id') != did]
                known['undone'] = True
                actions.append(f'undo {did}: restored provenance for {sorted(known.get("prior", {}))}')
                changed = prov_dirty = True
                # Mirror the restored LIVE values of the reversed fields into the roster, explicit clears included
                # (a cleared property is absent from `live`, so it mirrors as None). The forward decision was mirrored,
                # so without this the roster keeps the undone status and ratings until some later sync (Devin, 2026-12-01).
                back = {f: live.get(f) for f in known.get('prior', {}) if f not in ('Notes', 'Open Questions')}
                if back and not dry_run: roster_mirror(page_id, back)
            elif not known:
                ledger['decisions'][did] = {'undone': True, 'prior': {}, 'fields': []}
                actions.append(f'undo {did}: never applied, recorded')
                changed = True
                if d.get('notesAppend') and notes_landed(d['notesAppend'], live.get('Notes')):
                    # Undo never removes the Notes line, so the append still needs its provenance.
                    at = d.get('at') or datetime.now().isoformat(timespec='seconds')
                    _notes_prov(rec, live, at, did)
                    ledger['decisions'][did]['fields'] = ['Notes']
                    actions.append(f'undo {did}: Notes append is still in Notion, set_by jonathan on Notes')
                    prov_dirty = True
            continue
        if known: continue
        at = d.get('at') or datetime.now().isoformat(timespec='seconds')
        applied = {f: v for f, v in (d.get('after') or {}).items() if same_value(live.get(f), v)}
        notes_in = bool(d.get('notesAppend')) and notes_landed(d['notesAppend'], live.get('Notes'))
        if not applied and not notes_in:
            actions.append(f'decision {did}: nothing from it is live yet, skipped')
            continue
        prior = {f: rec['fields'].get(f) for f in applied}
        for f, v in applied.items():
            rec['fields'][f] = {'value': v, 'source_url': None, 'verified_at': at, 'set_by': 'jonathan', 'decision_id': did}
        for c in d.get('confirmed') or []:
            f = c['field']
            if f in applied or not same_value(live.get(f), c.get('value')): continue
            prior.setdefault(f, rec['fields'].get(f))
            kept = {k: v for k, v in (rec['fields'].get(f) or {}).items() if k not in ('unsure', 'confidence')}
            rec['fields'][f] = {**kept, 'value': c.get('value'), 'source_url': kept.get('source_url'),
                                'verified_at': at, 'set_by': 'jonathan', 'decision_id': did}
        for f in d.get('none') or []:
            if live.get(f): continue
            prior.setdefault(f, rec['fields'].get(f))
            rec['fields'][f] = {'value': None, 'source_url': None, 'verified_at': at, 'set_by': 'jonathan',
                                'confirmed_none': True, 'decision_id': did}
        if notes_in:
            _notes_prov(rec, live, at, did)  # deliberately not in `prior`: Undo never reverts a Notes append
        for a in d.get('answers') or []:
            rec.setdefault('answers', []).append({'question': a.get('question'), 'answer': a.get('answer'),
                                                  'field': a.get('field'), 'at': at, 'decision_id': did})
        touched = sorted(set(prior) | ({'Notes'} if notes_in else set()))
        ledger['decisions'][did] = {'at': at, 'action': d.get('action'), 'undone': False,
                                    'prior': prior, 'fields': touched}
        actions.append(f'decision {did} ({d.get("action")}): set_by jonathan on {touched}')
        prov_dirty = True
        mirror = {f: v for f, v in applied.items() if f != 'Open Questions'}
        if mirror and not dry_run: roster_mirror(page_id, mirror)
        changed = True
    if changed and not dry_run:
        if prov_dirty: _prov_save(page_id, rec)
        write_ledger(page_id, ledger)
    for line in actions: print(f'  {page_id}: {line}')
    return actions

def list_comments(page_id):
    out, cursor = [], None
    while True:
        r = api(f'comments?block_id={page_id}&page_size=100' + (f'&start_cursor={cursor}' if cursor else ''))
        out += r['results']
        if not r.get('has_more'): return out
        cursor = r['next_cursor']

def auto_ingest(page_id):
    """Per-page ingest at the start of a keeper write/read, so the contract guard sees a decision
    Jonathan just made in the web Review (provenance only reaches git hourly otherwise). The outcome is
    recorded in _INGEST: any reason it could not run (no bot ids, KEEPER_NO_INGEST, 403, error) makes
    ingest_gate refuse agent writes to contract fields on this page. It never raises."""
    bots = trusted_bot_ids()
    if not bots: _INGEST[page_id] = None; return  # nothing registered, so nothing to ingest and nothing to fear
    if os.environ.get('KEEPER_NO_INGEST') or ENV.get('KEEPER_NO_INGEST'): _INGEST[page_id] = 'KEEPER_NO_INGEST is set'; return
    try:
        ingest_page(page_id, list_comments(page_id), entry_dict(api(f'pages/{page_id}')), bots)
        _INGEST[page_id] = None
    except BaseException as e:
        if isinstance(e, KeyboardInterrupt): raise
        _INGEST[page_id] = f'ingest failed: {str(e)[:160]}'
        print(f'  (decision ingest failed for {page_id}: {e})', file=sys.stderr)

def cmd_ingest_decisions(page=None, since_hours=48, dry_run=False, fixture=None):
    """Record the web Review decisions as provenance (set_by jonathan). Hourly in CI
    (.github/workflows/ingest-decisions.yml) and per page at the start of keeper set/status/ask/get.

    Needs the web write integration's bot id in the contract's writeback_bot_ids (or the env override
    BLACKBOOK_WRITEBACK_BOT_IDS) and a Notion key that can read comments. With no id registered it
    does nothing and exits 0 (no writeback can have happened); it never trusts an unlisted author.
    --since HOURS   only pages edited in the last N hours (default 48; ingest is idempotent, overlap is free)
    --dry-run       print what would change, write nothing (no provenance, ledger or roster)
    --fixture FILE  JSON {"<page_id>": {"comments": [...], "live": {...}}}: no Notion access at all
                    (tests, and a safe dry run against a fake log)"""
    bots = trusted_bot_ids()
    if not bots:
        print('ingest-decisions: no writeback bot id registered (contract writeback_bot_ids is empty); nothing to ingest')
        return
    total = 0
    if fixture:
        for pid, item in json.load(open(fixture)).items():
            total += len(ingest_page(pid, item['comments'], item['live'], bots, dry_run))
    else:
        if page: rows = [api(f'pages/{page}')]
        else:
            since = (datetime.now(timezone.utc) - timedelta(hours=since_hours)).strftime('%Y-%m-%dT%H:%M:%SZ')
            rows = query_all({'timestamp': 'last_edited_time', 'last_edited_time': {'on_or_after': since}})
        for r in rows:
            # The query is DISCOVERY only. Comments are read first, then the page again, so an Undo that landed after
            # the batch read is mirrored from the restored values, not the stale ones (the ledger marks an undo done
            # for good, so a stale mirror would never be corrected). Same order as auto_ingest (Devin, 2026-12-01).
            comments = list_comments(r['id'])
            live = entry_dict(api(f"pages/{r['id']}"))
            total += len(ingest_page(r['id'], comments, live, bots, dry_run))
            time.sleep(0.35)
    print(f'ingest-decisions: {total} actions{" (dry run, nothing written)" if dry_run else ""}')

def cmd_set_notes(page_id, text):
    """Relocate Jonathan's OWN words from the page body into the Notes property.

    Notes is Jonathan's: cmd_set refuses it in both paths. This is the single
    sanctioned exception, for ONE job only — moving commentary HE wrote in the
    page body into the Notes field (his clipper writes into the body; his
    opinion belongs in the filterable field, not buried below images). It is
    his text, set_by jonathan, never agent-authored. Do NOT use this to write
    summaries or anything you composed — that is what AI Notes is for.
    """
    auto_ingest(page_id)
    ingest_gate(page_id, {'Notes': 1})
    api(f'pages/{page_id}', {'properties': {'Notes': encode('Notes', text)}})
    prov_update(page_id, {'Notes': text}, set_by='jonathan')
    print(f'set Notes on {page_id} (jonathan, relocated from body)')

def cmd_merge_options(field, mapping, dry_run=True, only=None, limit=None, delete=False):
    """Merge duplicate select / multi-select options: rewrite every row, then delete the old options.

    mapping is JSON {"old option": "canonical option", ...}. Dry run by default; pass --apply to write.
    Lessons (Notion API, cost us data once; 2026-11-29 cleanup of Location UK/GB/United Kingdom and
    Size 2-10 vs 2-10 with an en-dash):
    - Renaming an option by id is SILENTLY IGNORED, so a merge is a per-row rewrite to the canonical name,
      and only then a schema PATCH that drops the old option.
    - Option names match CASE-INSENSITIVELY: never merge two names that differ only in case (they
      collide and can strip tags). Refused below.
    - Multi-select rows can hold both the old and the canonical name (UK + United Kingdom): dedupe, keep order.
    - Rows whose field provenance is set_by jonathan are skipped and listed, never rewritten.
    - Old options are deleted only after a fresh query shows zero rows still using them (--delete).
    Back up first (scripts/backup_db.py) when more than 20 rows change.
    """
    mapping = json.loads(mapping)
    for old, new in mapping.items():
        if old.lower() == new.lower() and old != new:
            sys.exit(f'REFUSED: {old!r} -> {new!r} differ only in case; Notion matches options case-insensitively.')
    prop = schema()['properties'][field]
    kind = prop['type']
    if kind not in ('select', 'multi_select'): sys.exit(f'{field} is {kind}, not a select')
    names = {o['name'] for o in prop[kind]['options']}
    missing = [o for o in mapping if o not in names]
    if missing: print(f'note: not in schema (already gone?): {missing}')

    def values(r):
        p = r['properties'][field]
        if kind == 'multi_select': return [o['name'] for o in p['multi_select']]
        return [p['select']['name']] if p['select'] else []

    changed, skipped = [], []
    for r in query_all():
        if only and r['id'] != only: continue
        cur = values(r)
        if not any(c in mapping for c in cur): continue
        new = []
        for c in cur:
            c2 = mapping.get(c, c)
            if c2 not in new: new.append(c2)
        if prov_set_by(r['id'], field) == 'jonathan':
            skipped.append(r['id']); continue
        changed.append((r['id'], plain(r['properties']['Name']), cur, new))
    todo = changed[:limit] if limit else changed
    for pid, name, cur, new in todo:
        print(f'  {pid}  {name[:40]:40} {cur} -> {new}')
        if not dry_run:
            value = new if kind == 'multi_select' else new[0]
            api(f'pages/{pid}', {'properties': {field: encode(field, value)}})
            prov_update(pid, {field: value}, set_by='agent', source_url='keeper merge-options (duplicate option cleanup)')
            roster_mirror(pid, {field: value})
            time.sleep(0.35)
    print(f'merge-options {field}: {len(todo)} of {len(changed)} rows {"would change" if dry_run else "changed"}'
          + (f'; skipped set_by jonathan: {skipped}' if skipped else ''))
    if delete and not dry_run:
        global _schema
        _schema = None
        still = {}
        for r in query_all():
            for c in values(r):
                if c in mapping: still[c] = still.get(c, 0) + 1
        if still: sys.exit(f'NOT deleting: old options still in use {still}')
        keep = [{'id': o['id']} for o in schema()['properties'][field][kind]['options'] if o['name'] not in mapping]
        api(f'databases/{DB}', {'properties': {field: {kind: {'options': keep}}}})
        print(f'deleted options from {field}: {sorted(o for o in mapping if o in names)}')

def _roster_names():
    names = {}
    path = os.path.join(REPO, 'state', 'roster', 'designers.jsonl')
    if os.path.exists(path):
        for line in open(path):
            try: r = json.loads(line)
            except ValueError: continue
            if r.get('notion_page_id') and r.get('Name'): names[r['notion_page_id']] = r['Name']
    return names

def cmd_unsure(limit=None):
    """List entries with unsure fields, read from state/provenance (no Notion call).
    One JSON line per entry: page_id, name (provenance Name, else the designer
    roster JSONL by notion_page_id, else null) and {field: {unsure, confidence, value}}. For the orchestrator."""
    d = os.path.join(REPO, 'state', 'provenance')
    n = 0
    rnames = _roster_names()
    for fn in sorted(os.listdir(d)) if os.path.isdir(d) else []:
        if not fn.endswith('.json'): continue
        try: rec = json.load(open(os.path.join(d, fn)))
        except Exception: continue
        flagged = {f: {'unsure': r['unsure'], 'confidence': r.get('confidence'), 'value': r.get('value')}
                   for f, r in rec.get('fields', {}).items() if isinstance(r, dict) and r.get('unsure')}
        if not flagged: continue
        print(json.dumps({'page_id': rec.get('page_id', fn[:-5]),
                          'name': (rec['fields'].get('Name') or {}).get('value') or rnames.get(rec.get('page_id', fn[:-5])),
                          'unsure': flagged}, ensure_ascii=False))
        n += 1
        if limit and n >= limit: break

def cmd_log(text):
    with open(os.path.join(REPO, 'state', 'browser-log.md'), 'a') as f:
        f.write(f'- {datetime.now().isoformat(timespec="seconds")} — {text}\n')
    print('logged')

if __name__ == '__main__':
    a = sys.argv[1:]
    if not a: sys.exit(__doc__)
    cmd = a[0]
    # @file / - indirection for text+JSON payloads: lets a caller put multi-line
    # text (AI Notes, Open Questions, set JSON) in a file written by the Write tool
    # instead of on the command line. Keeping newlines (and any '#') off the shell
    # argv avoids Claude Code's "newline followed by #" command-injection guardrail,
    # which forced a manual approval on every multi-line keeper call (2026-06-16).
    def deref(s):
        if isinstance(s, str) and s.startswith('@'):
            with open(os.path.expanduser(s[1:])) as fh: return fh.read()
        if s == '-': return sys.stdin.read()
        return s
    a = [deref(x) if i >= 2 else x for i, x in enumerate(a)]
    if cmd == 'work' and len(a) > 1 and a[1] == 'pipeline':
        scope = a[a.index('--scope') + 1].split(',') if '--scope' in a else None
        tmo = int(a[a.index('--timeout') + 1]) if '--timeout' in a else LEASE_TIMEOUT_MIN
        cmd_pipeline(scope, tmo)
    elif cmd == 'work':
        lim = -1 if '--all' in a else (int(a[a.index('--limit') + 1]) if '--limit' in a else 10)
        off = int(a[a.index('--offset') + 1]) if '--offset' in a else 0
        oqf = 'feedback' if '--feedback' in a else ('empty' if '--empty-oq' in a else None)
        cmd_work(a[1], lim, off, oqf)
    elif cmd == 'lease':
        ph = a[a.index('--phase') + 1] if '--phase' in a else (a[3] if len(a) > 3 and not a[3].startswith('--') else None)
        ag = a[a.index('--agent') + 1] if '--agent' in a else None
        rid = a[a.index('--run-id') + 1] if '--run-id' in a else None
        cmd_lease(a[1], a[2] if len(a) > 2 else None, ph, ag, rid)
    elif cmd == 'new':
        # Lesson 2026-12-05: `keeper.py new --help` created a real entry named "--help".
        # A name that looks like a flag (or is empty) is refused before any write.
        if len(a) < 2 or not a[1].strip() or a[1].startswith('-'):
            sys.exit('usage: keeper.py new "<Name>" [@payload.json] [--source "..."] (name must not start with "-")')
        src = a[a.index('--source') + 1] if '--source' in a else None
        body = a[2] if len(a) > 2 and not a[2].startswith('--') else '{}'
        cmd_new(a[1], body, src)
    elif cmd == 'get': cmd_get(a[1])
    elif cmd == 'set':
        src = a[a.index('--source') + 1] if '--source' in a else None
        def flagval(fl):
            if fl not in a: return None
            i = a.index(fl)
            if i + 1 >= len(a) or a[i + 1].startswith('--'): sys.exit(f'{fl} needs @file or - (JSON map)')
            return a[i + 1]
        uns, conf = flagval('--unsure'), flagval('--confidence')
        cmd_set(a[1], a[2], src, from_jonathan='--from-jonathan' in a, unsure=uns, confidence=conf)
    elif cmd == 'unsure':
        cmd_unsure(int(a[a.index('--limit') + 1]) if '--limit' in a else None)
    elif cmd == 'ask': cmd_ask(a[1], a[2], keep_status='--keep-status' in a)
    elif cmd == 'set-notes':
        if '--relocated-from-body' not in a:
            sys.exit("CONTRACT: set-notes only relocates Jonathan's own body words. Pass --relocated-from-body to confirm.")
        cmd_set_notes(a[1], a[2])
    elif cmd == 'stamp-verified': cmd_stamp_verified()
    elif cmd == 'ingest-decisions':
        def opt(fl, default=None):
            return a[a.index(fl) + 1] if fl in a else default
        cmd_ingest_decisions(opt('--page'), int(opt('--since', 48)), '--dry-run' in a, opt('--fixture'))
    elif cmd == 'status': cmd_status(a[1], a[2])
    elif cmd == 'upload': cmd_upload(a[1], a[2])
    elif cmd == 'body-reset': cmd_body_reset(a[1])
    elif cmd == 'merge-options':
        only = a[a.index('--only') + 1] if '--only' in a else None
        lim = int(a[a.index('--limit') + 1]) if '--limit' in a else None
        cmd_merge_options(a[1], a[2], dry_run='--apply' not in a, only=only, limit=lim, delete='--delete' in a)
    elif cmd == 'log': cmd_log(' '.join(a[1:]))
    else: sys.exit(__doc__)
