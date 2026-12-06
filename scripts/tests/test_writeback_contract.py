"""Parity between keeper's contract guard and blackbook/writeback-contract.json, the allow-list the
owner-only web Review writeback shares (web/src/lib/writeback-contract.test.ts holds the web side).

Run: python3 -m unittest discover -s scripts/tests -v

The web app may set Verified and the judgment fields only when the owner presses a button. These
tests prove keeper still refuses every one of those for an agent, and that both sides agree on the
fields. They never touch Notion: api() is replaced and fails the test if called."""
import json, os, sys, unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
os.environ.setdefault('KEEPER_NO_INGEST', '1')
os.environ.setdefault('KEEPER_NO_MIRROR', '1')
import keeper  # noqa: E402

CONTRACT = json.load(open(os.path.join(os.path.dirname(os.path.dirname(HERE)), 'blackbook', 'writeback-contract.json')))
PAGE = '00000000-0000-4000-8000-000000000001'


def no_api(*a, **k):
    raise AssertionError('guard tests must not reach Notion')


class ContractParity(unittest.TestCase):
    def setUp(self):
        p0 = mock.patch.object(keeper, 'contract_bot_ids', return_value=['bot']); p0.start(); self.addCleanup(p0.stop)
        p1 = mock.patch.object(keeper, 'prov_set_by', return_value=None)
        p2 = mock.patch.object(keeper, 'api', side_effect=no_api)
        p1.start(); p2.start()
        self.addCleanup(p1.stop); self.addCleanup(p2.stop)
        keeper._INGEST.clear()
        keeper._INGEST[PAGE] = None  # ingest ran; the fail-closed tests below change this
        self.addCleanup(keeper._INGEST.clear)

    def refuses(self, fields):
        with self.assertRaises(SystemExit):
            keeper.guard(PAGE, fields)

    def test_judgment_fields_match(self):
        self.assertEqual(set(keeper.JUDGMENT_ZERO), set(CONTRACT['judgment_fields']))
        self.assertEqual(set(CONTRACT['agent_forbidden']['judgment_fields_except_zero_state']), set(keeper.JUDGMENT_ZERO))

    def test_agents_cannot_write_judgment_values(self):
        for field in CONTRACT['judgment_fields']:
            self.refuses({field: '5' if field == 'Rating' else 'Definitely'})

    def test_agents_cannot_write_notes_or_verified(self):
        for field in CONTRACT['agent_forbidden']['properties']:
            self.refuses({field: 'anything'})
        for value in CONTRACT['agent_forbidden']['entry_status_values']:
            self.refuses({'Entry Status': value})

    def test_agents_may_still_set_zero_states_and_the_other_statuses(self):
        keeper.guard(PAGE, {'Work With?': 'Unvetted', 'Worked Together': 'Never', 'Familiarity': "Don't know them"})
        for status in ('Enriching', 'Needs Review', 'Revisit'):
            keeper.guard(PAGE, {'Entry Status': status})

    def test_from_jonathan_still_refuses_notes_and_status(self):
        for field in ('Notes', 'Entry Status'):
            with self.assertRaises(SystemExit):
                keeper.cmd_set(PAGE, json.dumps({field: 'Verified' if field == 'Entry Status' else 'x'}), from_jonathan=True)

    def test_set_notes_still_needs_the_relocation_flag(self):
        env = dict(os.environ)
        import subprocess
        r = subprocess.run([sys.executable, os.path.join(os.path.dirname(HERE), 'keeper.py'), 'set-notes', PAGE, 'x'], capture_output=True, text=True, env=env)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('relocates', r.stderr + r.stdout)

    def test_contract_never_writes_what_keeper_never_writes(self):
        for field in ('Images', 'Email', 'Day Rate', 'Source', 'AI Notes', 'Name', 'Works At', 'Works At Link'):
            self.assertIn(field, CONTRACT['never_written'])
            self.assertNotIn(field, CONTRACT['editable_fields'] + CONTRACT['owner_properties'])
        self.assertTrue(set(keeper.AGENT_FIELDS) & set(CONTRACT['owner_properties']) >= {'Entry Status', 'Open Questions'})


class FailClosed(unittest.TestCase):
    """With a web write integration registered, agents may not write ANY contract field when the decision
    log could not be ingested. With none registered the gate is open."""

    def setUp(self):
        keeper._INGEST.clear()
        self.addCleanup(keeper._INGEST.clear)
        p = mock.patch.object(keeper, 'prov_set_by', return_value=None); p.start(); self.addCleanup(p.stop)
        self.ids = mock.patch.object(keeper, 'contract_bot_ids', return_value=['bot']); self.ids.start(); self.addCleanup(self.ids.stop)

    def all_fields(self):
        return set(CONTRACT['editable_fields']) | set(CONTRACT['owner_properties']) | set(CONTRACT['judgment_fields'])

    def assert_all_refused(self, why):
        for f in sorted(self.all_fields()):
            with self.assertRaises(SystemExit, msg=f) as ctx:
                keeper.guard(PAGE, {f: 'x'})
            self.assertIn('cannot confirm', str(ctx.exception))
            self.assertIn(why, str(ctx.exception))
        keeper.guard(PAGE, {'Images': ['a.jpg'], 'AI Notes': 'x', 'Source': 'x'})  # outside the contract: fine

    def run_ingest(self, env, api):
        with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(keeper, 'ENV', {}), \
                mock.patch.object(keeper, 'list_comments', side_effect=api), mock.patch.object(keeper, 'api', side_effect=no_api):
            keeper.auto_ingest(PAGE)

    def test_the_committed_list_is_exactly_the_shared_integration(self):
        self.assertEqual(CONTRACT['writeback_bot_ids'], ['3390bcac-5afa-4377-a332-fe81f88bd032'])
        self.ids.stop()
        with mock.patch.object(keeper, 'ENV', {}), mock.patch.dict(os.environ, {'BLACKBOOK_WRITEBACK_BOT_IDS': ''}):
            self.assertEqual(keeper.trusted_bot_ids(), {'3390bcac5afa4377a332fe81f88bd032'})
        self.ids.start()

    def test_agents_can_never_create_comments(self):
        # The shared integration's comments are trusted as decisions, so keeper refuses the verb outright.
        with mock.patch.object(keeper.urllib.request, 'urlopen', side_effect=AssertionError('reached the network')):
            for path in ('comments', 'comments?x=1', '/comments'):
                with self.assertRaises(SystemExit) as ctx:
                    keeper.api(path, {'parent': {'page_id': PAGE}, 'rich_text': []}, method='POST')
                self.assertIn('never create Notion comments', str(ctx.exception))

    def test_bot_ids_compare_lowercase_without_dashes(self):
        self.ids.stop()
        with mock.patch.object(keeper, 'contract_bot_ids', return_value=['AB-CD']), mock.patch.object(keeper, 'ENV', {}), \
                mock.patch.dict(os.environ, {'BLACKBOOK_WRITEBACK_BOT_IDS': 'EF-gh'}):
            self.assertEqual(keeper.trusted_bot_ids(), {'abcd', 'efgh'})
            comments = [{'created_by': {'id': 'aB-cD'}, 'rich_text': []}]
            keeper.decode_decision_log(comments, keeper.trusted_bot_ids())  # does not raise; author matched
        self.ids.start()

    def test_empty_list_means_the_gate_is_open(self):
        with mock.patch.object(keeper, 'contract_bot_ids', return_value=[]), mock.patch.object(keeper, 'ENV', {}), \
                mock.patch.dict(os.environ, {'BLACKBOOK_WRITEBACK_BOT_IDS': '', 'KEEPER_NO_INGEST': '1'}):
            keeper.ingest_gate(PAGE, {f: 1 for f in self.all_fields()})  # ingest never attempted: still open
            keeper.auto_ingest(PAGE)
            self.assertIsNone(keeper._INGEST[PAGE])
            keeper.guard(PAGE, {'Capabilities': ['Web design'], 'Work Status': 'Freelance'})

    def test_empty_list_still_keeps_the_per_field_contract(self):
        with mock.patch.object(keeper, 'contract_bot_ids', return_value=[]), mock.patch.object(keeper, 'ENV', {}), mock.patch.dict(os.environ, {'BLACKBOOK_WRITEBACK_BOT_IDS': ''}):
            for fields in ({'Notes': 'x'}, {'Entry Status': 'Verified'}, {'Rating': '5'}):
                with self.assertRaises(SystemExit):
                    keeper.guard(PAGE, fields)

    def test_non_empty_list_and_never_attempted_is_closed(self):
        self.assert_all_refused('has not run')

    def test_non_empty_list_and_no_ingest_flag_is_closed(self):
        self.run_ingest({'BLACKBOOK_WRITEBACK_BOT_IDS': '', 'KEEPER_NO_INGEST': '1'}, lambda *_: [])
        self.assert_all_refused('KEEPER_NO_INGEST')

    def test_env_override_alone_also_registers_an_integration(self):
        self.ids.stop()
        with mock.patch.object(keeper, 'contract_bot_ids', return_value=[]), mock.patch.dict(os.environ, {'BLACKBOOK_WRITEBACK_BOT_IDS': 'bot', 'KEEPER_NO_INGEST': '1'}), mock.patch.object(keeper, 'ENV', {}):
            self.run_ingest({}, lambda *_: [])
            self.assert_all_refused('KEEPER_NO_INGEST')
        self.ids.start()

    def test_non_empty_list_and_comments_forbidden_or_any_error_is_closed(self):
        for failure in (SystemExit('API error 403 on GET comments'), RuntimeError('boom')):
            keeper._INGEST.clear()
            def fail(*_, failure=failure):
                raise failure
            self.run_ingest({'BLACKBOOK_WRITEBACK_BOT_IDS': '', 'KEEPER_NO_INGEST': ''}, fail)
            self.assert_all_refused('ingest failed')

    def test_every_keeper_write_path_is_gated(self):
        keeper._INGEST[PAGE] = 'test'
        for call in (lambda: keeper.cmd_set(PAGE, json.dumps({'Capabilities': ['Web design']})),
                     lambda: keeper.cmd_set(PAGE, json.dumps({'Capabilities': ['Web design']}), from_jonathan=True),
                     lambda: keeper.cmd_status(PAGE, 'Revisit'),
                     lambda: keeper.cmd_ask(PAGE, '1. Rating?'),
                     lambda: keeper.cmd_set_notes(PAGE, 'x')):
            with mock.patch.object(keeper, 'auto_ingest'), self.assertRaises(SystemExit) as ctx:
                call()
            self.assertIn('cannot confirm', str(ctx.exception))

    def test_a_successful_ingest_reopens_writes(self):
        keeper._INGEST[PAGE] = None
        keeper.guard(PAGE, {'Capabilities': ['Web design']})


if __name__ == '__main__':
    unittest.main()
