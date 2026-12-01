"""keeper.py ingest-decisions on recorded comment fixtures, against a temp repo.
No Notion access: comments and live values are passed in. Run: python3 -m unittest discover -s scripts/tests -v"""
import json, os, subprocess, sys, tempfile, unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)
os.environ['KEEPER_NO_INGEST'] = '1'
os.environ['KEEPER_NO_MIRROR'] = '1'
import keeper  # noqa: E402

BOT, FOREIGN = 'bot-web', 'someone-else'
PAGE = '00000000-0000-4000-8000-000000000001'
D1, D2 = '00000000-0000-4000-9000-000000000001', '00000000-0000-4000-9000-000000000002'


def comment(rec, by=BOT):
    raw = keeper.DECISION_PREFIX + json.dumps(rec)
    return {'id': 'c', 'created_by': {'id': by}, 'rich_text': [{'plain_text': raw[:1500]}, {'plain_text': raw[1500:]}]}


def decision(did=D1, **over):
    rec = {'v': 1, 'kind': 'decision', 'decisionId': did, 'entryId': PAGE, 'action': 'approve', 'at': '2026-12-01T10:00:00.000Z',
           'date': '2026-12-01',
           'before': {'Rating': None, 'Familiarity': "Don't know them", 'Entry Status': 'Needs Review', 'Status Last Verified': None},
           'after': {'Rating': '5', 'Familiarity': 'Met or spoken', 'Entry Status': 'Verified', 'Status Last Verified': '2026-12-01'},
           'notesAppend': None, 'knowHash': None, 'answers': [], 'none': [], 'confirmed': []}
    rec.update(over)
    return rec


LIVE = {'Rating': '5', 'Familiarity': 'Met or spoken', 'Entry Status': 'Verified', 'Status Last Verified': '2026-12-01', 'Capabilities': ['Web design']}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        for name, value in (('REPO', self.tmp.name), ('DECISIONS_DIR', os.path.join(self.tmp.name, 'state', 'decisions'))):
            p = mock.patch.object(keeper, name, value); p.start(); self.addCleanup(p.stop)
        os.makedirs(os.path.join(self.tmp.name, 'state', 'provenance'))

    def prov(self):
        with open(keeper.prov_path(PAGE)) as f: return json.load(f)

    def seed(self, fields):
        keeper._prov_save(PAGE, {'page_id': PAGE, 'migrated_at': None, 'fields': fields})

    def ingest(self, comments, live=LIVE, dry=False):
        with mock.patch('sys.stdout'):
            return keeper.ingest_page(PAGE, comments, live, {BOT}, dry)


class Ingest(Base):
    def test_applied_fields_become_set_by_jonathan_and_idempotent(self):
        self.seed({'Rating': {'value': None, 'set_by': 'agent', 'source_url': None, 'verified_at': 'x'}})
        self.ingest([comment(decision())])
        fields = self.prov()['fields']
        for f in ('Rating', 'Familiarity', 'Entry Status', 'Status Last Verified'):
            self.assertEqual(fields[f]['set_by'], 'jonathan', f)
            self.assertEqual(fields[f]['decision_id'], D1)
        self.assertEqual(fields['Rating']['value'], '5')
        before = open(keeper.prov_path(PAGE)).read()
        self.assertEqual(self.ingest([comment(decision())]), [])
        self.assertEqual(open(keeper.prov_path(PAGE)).read(), before)

    def test_guard_then_refuses_agents_on_ingested_fields(self):
        self.ingest([comment(decision(after={'Capabilities': ['Web design']}, before={'Capabilities': ['Brand identity']}))])
        keeper._INGEST[PAGE] = None  # ingest ran; the refusal below must come from set_by jonathan alone
        self.addCleanup(keeper._INGEST.clear)
        with mock.patch.object(keeper, 'api', side_effect=AssertionError('no notion')):
            with self.assertRaises(SystemExit):
                keeper.guard(PAGE, {'Capabilities': ['Typography']})

    def test_a_decision_whose_write_never_landed_locks_nothing(self):
        live = dict(LIVE, Rating=None, Familiarity="Don't know them", **{'Entry Status': 'Needs Review', 'Status Last Verified': None})
        self.assertEqual(len(self.ingest([comment(decision())], live)), 1)
        self.assertFalse(os.path.exists(keeper.prov_path(PAGE)))
        self.ingest([comment(decision())], LIVE)  # it lands later, and is picked up then
        self.assertEqual(self.prov()['fields']['Rating']['set_by'], 'jonathan')

    def test_forged_comments_are_ignored(self):
        self.ingest([comment(decision(), by=FOREIGN)])
        self.assertFalse(os.path.exists(keeper.prov_path(PAGE)))
        self.ingest([comment(decision())])
        self.ingest([comment({'v': 1, 'kind': 'undo', 'decisionId': D1, 'entryId': PAGE, 'at': 'x'}, by=FOREIGN)])
        self.assertEqual(self.prov()['fields']['Rating']['set_by'], 'jonathan')

    def test_duplicate_decision_comments_apply_once(self):
        self.ingest([comment(decision()), comment(decision())])
        self.assertEqual(list(keeper.read_ledger(PAGE)['decisions']), [D1])

    def test_undo_restores_the_provenance_it_replaced(self):
        agent = {'value': None, 'set_by': 'agent', 'source_url': 's', 'verified_at': 'x', 'unsure': 'maybe'}
        self.seed({'Rating': agent})
        self.ingest([comment(decision())])
        undo = comment({'v': 1, 'kind': 'undo', 'decisionId': D1, 'entryId': PAGE, 'at': 'y'})
        self.ingest([comment(decision()), undo], dict(LIVE, Rating=None))
        fields = self.prov()['fields']
        self.assertEqual(fields['Rating'], agent)
        self.assertNotIn('Familiarity', fields)
        self.assertTrue(keeper.read_ledger(PAGE)['decisions'][D1]['undone'])

    def test_undo_of_an_ingested_decision_mirrors_the_restored_values_into_the_roster(self):
        # Devin 4753104652: the forward ingest mirrored the approval into the roster, the undo must mirror it back,
        # explicit clears included. Dry runs write nothing.
        import roster
        roster_dir = os.path.join(self.tmp.name, 'roster'); os.makedirs(roster_dir)
        for name, value in (('DESIGNERS', os.path.join(roster_dir, 'designers.jsonl')), ('STUDIOS', os.path.join(roster_dir, 'studios.jsonl')), ('TENURES', os.path.join(roster_dir, 'tenures.jsonl'))):
            p = mock.patch.object(roster, name, value); p.start(); self.addCleanup(p.stop)
        env = mock.patch.dict(os.environ, {'KEEPER_NO_MIRROR': ''}); env.start(); self.addCleanup(env.stop)
        mock.patch.object(keeper, 'ENV', {}).start(); self.addCleanup(mock.patch.stopall)
        row = lambda: roster.find_designer(notion_page_id=PAGE)
        undo = comment({'v': 1, 'kind': 'undo', 'decisionId': D1, 'entryId': PAGE, 'at': 'y'})
        self.ingest([comment(decision())])
        self.assertEqual((row()['Entry Status'], row()['status'], row()['Rating']), ('Verified', 'Verified', '5'))
        undone = dict(LIVE, Familiarity="Don't know them", **{'Entry Status': 'Needs Review', 'Status Last Verified': None})
        del undone['Rating']  # cleared in Notion: entry_dict omits empty properties
        before = open(roster.DESIGNERS).read()
        self.ingest([comment(decision()), undo], undone, dry=True)
        self.assertEqual(open(roster.DESIGNERS).read(), before, 'a dry run never touches the roster')
        self.ingest([comment(decision()), undo], undone)
        self.assertEqual((row()['Entry Status'], row()['status'], row()['Familiarity']), ('Needs Review', 'Needs Review', "Don't know them"))
        self.assertIsNone(row()['Rating'])
        self.assertIsNone(row()['Status Last Verified'])
        after = open(roster.DESIGNERS).read()
        self.ingest([comment(decision()), undo], undone)  # the ledger makes the next pass a no-op
        self.assertEqual(open(roster.DESIGNERS).read(), after)

    def test_undo_in_the_same_run_means_the_decision_is_never_applied(self):
        undo = comment({'v': 1, 'kind': 'undo', 'decisionId': D1, 'entryId': PAGE, 'at': 'y'})
        self.ingest([comment(decision()), undo])
        self.assertFalse(os.path.exists(keeper.prov_path(PAGE)))
        self.ingest([comment(decision()), undo])  # and stays that way
        self.assertFalse(os.path.exists(keeper.prov_path(PAGE)))

    def test_none_answers_confirmations_free_text_and_notes(self):
        import hashlib
        prior = 'Mine.'
        line = 'Jonathan 2026-12-01 (Blackbook): Met at Typo.'
        notes = {'date': '2026-12-01', 'hash': hashlib.sha256(line.encode()).hexdigest()[:16],
                 'before': {'hash': hashlib.sha256(prior.encode()).hexdigest()[:16], 'bytes': len(prior.encode())}}
        rec = decision(after={'Entry Status': 'Verified'}, before={'Entry Status': 'Needs Review'}, none=['LinkedIn'],
                       confirmed=[{'field': 'Capabilities', 'value': ['Web design']}], notesAppend=notes,
                       answers=[{'questionIndex': 0, 'question': 'Is she at Pentagram?', 'answer': 'Yes since March'}])
        self.seed({'Capabilities': {'value': ['Web design'], 'set_by': 'agent', 'source_url': 'u', 'verified_at': 'x', 'unsure': 'web or brand', 'confidence': 0.85}})
        self.ingest([comment(rec)], dict(LIVE, **{'Entry Status': 'Verified', 'Notes': f'{prior}\n{line}'}))
        p = self.prov()
        self.assertTrue(p['fields']['LinkedIn']['confirmed_none'])
        self.assertIsNone(p['fields']['LinkedIn']['value'])
        self.assertEqual(p['fields']['Capabilities']['set_by'], 'jonathan')
        self.assertNotIn('unsure', p['fields']['Capabilities'])
        self.assertEqual(p['fields']['Notes']['set_by'], 'jonathan')
        self.assertEqual(p['answers'][0]['answer'], 'Yes since March')
        with mock.patch.object(keeper, 'api', side_effect=AssertionError('no notion')):
            keeper._INGEST[PAGE] = None
            with self.assertRaises(SystemExit):  # agents may not fill a link he said does not exist
                keeper.guard(PAGE, {'LinkedIn': 'https://linkedin.com/in/x'})

    def _notes_decision(self):
        import hashlib
        prior, line = 'Mine.', 'Jonathan 2026-12-01 (Blackbook): Met at Typo.'
        notes = {'date': '2026-12-01', 'hash': hashlib.sha256(line.encode()).hexdigest()[:16],
                 'before': {'hash': hashlib.sha256(prior.encode()).hexdigest()[:16], 'bytes': len(prior.encode())}}
        return decision(notesAppend=notes), f'{prior}\n{line}'

    def test_undo_after_ingest_keeps_the_notes_provenance_the_append_still_has(self):
        # Web Undo never removes a Notes line, so provenance must not be rolled back with the reversible fields.
        rec, notes_text = self._notes_decision()
        undo = comment({'v': 1, 'kind': 'undo', 'decisionId': D1, 'entryId': PAGE, 'at': 'y'})
        self.ingest([comment(rec)], dict(LIVE, Notes=notes_text))
        self.assertEqual(self.prov()['fields']['Notes']['set_by'], 'jonathan')
        undone_live = dict(LIVE, Rating=None, Familiarity="Don't know them", Notes=notes_text, **{'Entry Status': 'Needs Review', 'Status Last Verified': None})
        self.ingest([comment(rec), undo], undone_live)
        fields = self.prov()['fields']
        self.assertEqual(fields['Notes']['set_by'], 'jonathan', 'the signed line is still in Notes')
        self.assertEqual(fields['Notes']['decision_id'], D1)
        self.assertNotIn('Rating', fields, 'the reversible fields are still restored')

    def test_undo_seen_with_its_decision_still_records_the_notes_append(self):
        rec, notes_text = self._notes_decision()
        undo = comment({'v': 1, 'kind': 'undo', 'decisionId': D1, 'entryId': PAGE, 'at': 'y'})
        undone_live = dict(LIVE, Rating=None, Familiarity="Don't know them", Notes=notes_text, **{'Entry Status': 'Needs Review', 'Status Last Verified': None})
        self.ingest([comment(rec), undo], undone_live)
        fields = self.prov()['fields']
        self.assertEqual(fields['Notes']['set_by'], 'jonathan')
        self.assertNotIn('Rating', fields, 'the undone decision applied nothing else')
        self.assertTrue(keeper.read_ledger(PAGE)['decisions'][D1]['undone'])
        self.ingest([comment(rec), undo], undone_live)  # and stays that way
        self.assertEqual(self.prov()['fields']['Notes']['set_by'], 'jonathan')

    def test_confirmation_matches_the_live_link_whatever_its_slash_or_case(self):
        rec = decision(after={'Entry Status': 'Verified'}, before={'Entry Status': 'Needs Review'},
                       confirmed=[{'field': 'Website', 'value': 'https://Alex.Design/'}])
        self.seed({'Website': {'value': 'https://alex.design', 'set_by': 'agent', 'source_url': 'u', 'verified_at': 'x', 'unsure': 'stale?'}})
        self.ingest([comment(rec)], dict(LIVE, **{'Entry Status': 'Verified', 'Website': 'https://alex.design'}))
        f = self.prov()['fields']['Website']
        self.assertEqual(f['set_by'], 'jonathan')
        self.assertNotIn('unsure', f)

    def test_url_equivalent_is_narrow(self):
        eq = keeper.url_equivalent
        self.assertTrue(eq('https://alex.design', 'https://alex.design/'))
        self.assertTrue(eq('HTTPS://Alex.Design', 'https://alex.design'))
        self.assertFalse(eq('https://alex.design/work', 'https://alex.design/work/'))
        self.assertFalse(eq('https://alex.design/Work', 'https://alex.design/work'))
        self.assertFalse(eq('https://alex.design', 'http://alex.design'))
        self.assertTrue(keeper.same_value(None, ''))

    def test_notes_provenance_needs_the_prefix_to_hold(self):
        import hashlib
        prior = 'Mine.'
        n = {'date': '2026-12-01', 'hash': 'x', 'before': {'hash': hashlib.sha256(prior.encode()).hexdigest()[:16], 'bytes': 5}}
        self.assertTrue(keeper.notes_landed(n, 'Mine.\nJonathan ...'))
        self.assertFalse(keeper.notes_landed(n, 'Mine.'))
        self.assertFalse(keeper.notes_landed(n, 'Edited.\nJonathan ...'))

    def test_dry_run_writes_nothing(self):
        actions = self.ingest([comment(decision())], dry=True)
        self.assertEqual(len(actions), 1)
        self.assertFalse(os.path.exists(keeper.prov_path(PAGE)))
        self.assertFalse(os.path.exists(keeper.ledger_path(PAGE)))


class Chunking(unittest.TestCase):
    def test_an_emoji_at_index_1899_is_never_split(self):
        text = 'a' * 1899 + '\U0001F600' + 'b' * 50
        pieces = keeper.chunk_text(text)
        self.assertEqual(''.join(pieces), text)
        for piece in pieces:
            self.assertLessEqual(len(piece.encode('utf-16-le')) // 2, 1900)
            piece.encode('utf-8')  # raises on a lone surrogate
        self.assertTrue(any('\U0001F600' in p for p in pieces))
        self.assertEqual(keeper.chunk_text(''), [])

    def test_encode_uses_it_for_rich_text(self):
        with mock.patch.object(keeper, 'schema', return_value={'properties': {'Open Questions': {'type': 'rich_text'}}}):
            items = keeper.encode('Open Questions', 'a' * 1899 + '\U0001F600' + 'b' * 5)['rich_text']
        self.assertEqual(len(items), 2)
        self.assertEqual(''.join(i['text']['content'] for i in items), 'a' * 1899 + '\U0001F600' + 'b' * 5)


class ScanOrder(Base):
    """Devin 4753198440: the hourly scan queries a batch of pages, then loads comments page by page. An Undo that lands in
    between must not be mirrored from the older snapshot, because the ledger then marks the undo done for good."""
    def test_scan_rereads_the_page_after_its_comments_before_marking_an_undo(self):
        old = {'Rating': '5', 'Entry Status': 'Verified'}  # the discovery snapshot, before the Undo
        restored = {'Entry Status': 'Needs Review'}  # a cleared Rating is absent
        undo = {'v': 1, 'kind': 'undo', 'decisionId': D1, 'entryId': PAGE, 'at': '2026-12-01T10:05:00.000Z'}
        fresh = {'id': PAGE, 'properties': {}}
        seen = []
        def fake_ingest(page_id, comments, live, bots, dry_run=False):
            seen.append(live)
            return []
        row = {'id': PAGE, 'properties': {}}
        order = []
        with mock.patch.object(keeper, 'trusted_bot_ids', return_value={BOT}), \
             mock.patch.object(keeper, 'query_all', return_value=[row]), \
             mock.patch.object(keeper, 'list_comments', side_effect=lambda pid: order.append('comments') or [comment(decision()), comment(undo)]), \
             mock.patch.object(keeper, 'api', side_effect=lambda path, *a, **k: order.append('page') or fresh), \
             mock.patch.object(keeper, 'entry_dict', side_effect=lambda r: old if r is row else restored), \
             mock.patch.object(keeper, 'ingest_page', side_effect=fake_ingest), \
             mock.patch.object(keeper.time, 'sleep'), mock.patch('sys.stdout'):
            keeper.cmd_ingest_decisions()
        self.assertEqual(order, ['comments', 'page'])
        self.assertEqual(seen, [restored], 'ingest saw the post-undo page, not the discovery snapshot')


class Cli(Base):
    def run_cli(self, *args, bots=BOT):
        env = dict(os.environ, BLACKBOOK_WRITEBACK_BOT_IDS=bots, KEEPER_NO_MIRROR='1', KEEPER_REPO=self.tmp.name)
        return subprocess.run([sys.executable, os.path.join(SCRIPTS, 'keeper.py'), *args], capture_output=True, text=True, env=env)

    def fixture(self, comments, live=LIVE):
        self.n = getattr(self, 'n', 0) + 1
        path = os.path.join(self.tmp.name, f'fixture{self.n}.json')
        with open(path, 'w') as f: json.dump({PAGE: {'comments': comments, 'live': live}}, f)
        return path

    def test_cli_dry_run_against_a_fake_log(self):
        r = self.run_cli('ingest-decisions', '--dry-run', '--fixture', self.fixture([comment(decision())]))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('set_by jonathan', r.stdout)
        self.assertIn('dry run, nothing written', r.stdout)

    def test_a_comment_from_an_unlisted_author_is_ignored(self):
        # The committed list now holds the shared integration; BOT (a test id) is not in it and no override is given.
        r = self.run_cli('ingest-decisions', '--fixture', self.fixture([comment(decision())]), bots='')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('0 actions', r.stdout)
        self.assertFalse(os.path.exists(keeper.prov_path(PAGE)))

    def test_get_shows_none_and_answers(self):
        rec = decision(after={'Entry Status': 'Verified'}, before={}, none=['LinkedIn'], answers=[{'questionIndex': 0, 'question': 'q?', 'answer': 'a'}])
        self.ingest([comment(rec)])
        with mock.patch.object(keeper, 'api', return_value={'id': PAGE, 'properties': {}}), mock.patch.object(keeper, 'auto_ingest'), mock.patch('builtins.print') as shown:
            keeper.cmd_get(PAGE)
        out = json.loads(shown.call_args[0][0])
        self.assertEqual(out['_confirmed_none'], ['LinkedIn'])
        self.assertEqual(out['_jonathan_answers'][0]['answer'], 'a')


if __name__ == '__main__':
    unittest.main()
