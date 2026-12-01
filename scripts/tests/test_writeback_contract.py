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
        p1 = mock.patch.object(keeper, 'prov_set_by', return_value=None)
        p2 = mock.patch.object(keeper, 'api', side_effect=no_api)
        p1.start(); p2.start()
        self.addCleanup(p1.stop); self.addCleanup(p2.stop)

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


if __name__ == '__main__':
    unittest.main()
