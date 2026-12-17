"""No host changes. All I/O in these policy tests is fake."""
import importlib.util
import json
from pathlib import Path
import subprocess
import contextlib
import sys
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('host_guard', Path(__file__).with_name('host-security.py'))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class HostPolicy(unittest.TestCase):
    def setUp(self):
        self.files = {}
        self.current = ''
        self.calls = []
        self.peer = '192.0.2.10'
        self.operator = 'demo-admin'
        for change in [
            patch.object(guard, 'load_file', side_effect=self.files.get),
            patch.object(guard, 'atomic', side_effect=self.save),
            patch.object(guard, 'run', side_effect=self.execute),
            patch.object(guard.subprocess, 'run', side_effect=AssertionError('No host calls in tests')),
        ]:
            change.start()
            self.addCleanup(change.stop)

    def save(self, path, text, mode=0o600):
        self.files[path] = text

    def execute(self, *argv, content=None):
        self.calls.append(argv)
        if argv[0] == guard.NFT:
            if argv[1:] == ('list', 'tables'):
                return 'table inet another_table\n' + ('table inet ' + guard.TABLE + '\n' if self.current else '')
            if argv[1:] == ('-n', 'list', 'table', 'inet', guard.TABLE):
                return self.current
            if argv[1:] == ('get', 'element', 'inet', guard.TABLE, 'preview_ports', '{', '443', '}'):
                self.assertIn('elements = { 443 }', self.current)
                return ''
            if argv[1:] == ('--check', '-f', '-'):
                self.assertNotIn('flush ruleset', content)
                self.assertNotIn('another_table', content)
                return ''
            if argv[1:] == ('-f', '-'):
                self.assertEqual(self.calls[-2], (guard.NFT, '--check', '-f', '-'))
                self.current = content if 'chain nexus_guard_v1' in content else ''
                return ''
        if argv[0] == guard.SYSTEMCTL:
            return ''
        if argv[0] == '/usr/bin/apt-config':
            return "E='1'\nP='1'\nU='1'\nR='false'\n"
        self.fail('Unexpected host operation')

    def request(self, action, now=100, boot='unit', **extras):
        data = dict(action=action, peer=self.peer, operator=self.operator, nas=['198.51.100.8'], exporters=['203.0.113.12'])
        if action == 'stage':
            data['management'] = ['192.0.2.0/24']
        data.update(extras)
        return guard.transact(data, boot, now)

    def test_expiring_trial_and_confirmation(self):
        self.assertFalse(self.request('status')['firewall'])
        self.assertFalse(self.calls)
        trial = self.request('stage')['pending']
        self.assertEqual(trial['seconds_remaining'], 90)
        self.assertIn('timeout 90s', self.current)
        self.assertIn('tcp dport @preview_ports goto preview_', self.current)
        self.assertNotIn('udp dport', self.current)
        self.assertNotIn(guard.UNIT, self.files)
        self.assertEqual(self.request('status', now=120)['pending']['seconds_remaining'], 70)
        self.assertTrue(self.request('confirm', now=121, id=trial['id'])['firewall'])
        self.assertIn('network-pre.target', self.files[guard.UNIT])
        self.assertNotIn('preview_ports', self.current)
        self.assertIn('tcp dport 443 jump nx_dashboard', self.current)
        self.assertIn('udp dport { 1812, 1813 } jump nx_radius', self.current)
        self.assertIn('udp dport 2055 jump nx_flow', self.current)
        self.assertIn('198.51.100.8', self.current)
        self.assertIn('203.0.113.12', self.current)
        self.assertIn('iifname "lo" return', self.current)
        self.assertNotIn('dport 22', self.current)
        self.assertTrue(self.request('status', nas=['198.51.100.9'])['stale'])
        self.request('stage', management=['192.0.2.10'])
        self.assertIn('tcp dport 443 jump nx_dashboard', self.current)
        self.assertIn('timeout 90s', self.current)
        self.assertTrue(self.request('status', now=210)['firewall'])
        self.assertFalse(self.request('disable', now=211)['firewall'])
        self.assertEqual(self.current, '')
        self.assertIsNone(json.loads(self.files[guard.STATE])['active'])

    def test_rejects_malformed_networks_and_wrong_peer_before_any_changes(self):
        for extra in [{'management': []}, {'nas': []}, {'management': ['0.0.0.0/0']},
                      {'management': ['192.0.2.9/24']}, {'management': ['198.51.100.8']},
                      {'exporters': ['bad-address']}, {'peer': '127.0.0.1'}, {'port': 81}]:
            with self.assertRaises((ValueError, guard.PolicyError)):
                self.request('stage', **extra)
        self.assertFalse(self.files)
        self.assertFalse(self.calls)

    def test_preview_identity_expiry_and_rollback(self):
        trial = self.request('stage')['pending']
        self.assertFalse(self.request('status', operator='other')['pending']['can_confirm'])
        for extra in [{'peer': '192.0.2.20'}, {'operator': 'other'}, {'boot': 'different'},
                      {'now': 190}, {'nas': ['198.51.100.9']}]:
            with self.assertRaises(guard.PolicyError):
                self.request('confirm', id=trial['id'], **extra)
        self.assertIsNone(self.request('status', now=191)['pending'])
        self.assertIsNone(self.request('cancel', id=trial['id'])['pending'])
        self.assertFalse(self.current)

    def test_ipv6_management_and_foreign_table_preserved(self):
        self.peer = '2001:db8::1'
        self.request('stage', management=['2001:db8::/64'])
        self.assertIn('ip6 saddr { 2001:db8::/64 } return', self.current)
        self.current = 'unmanaged'
        with self.assertRaises(guard.PolicyError):
            self.request('stage', now=220, management=['2001:db8::1'])
        self.assertEqual('unmanaged', self.current)

    def test_overlapping_management_ranges_are_normalized(self):
        self.request('stage', management=['192.0.2.0/24', '192.0.2.10'])
        self.assertIn('ip saddr { 192.0.2.0/24 } return', self.current)

    @unittest.skipUnless(sys.platform == 'linux', 'Linux broker contract')
    def test_control_worker_receives_no_dynamic_arguments(self):
        spec = importlib.util.spec_from_file_location('broker', Path(__file__).with_name('update-broker.py'))
        broker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(broker)
        control = broker.Control(active=lambda: False)
        reply = subprocess.CompletedProcess([], 0, stdout=b'{"updates":false}')
        with patch.object(control, 'lock', return_value=contextlib.nullcontext()), patch.object(broker, 'trusted_helper'), \
                patch.object(broker.os.path, 'lexists', return_value=False), patch.object(broker.subprocess, 'run', return_value=reply) as invoke:
            data = {'action': 'stage', 'management': ['192.0.2.10']}
            self.assertEqual({'updates': False}, control.host_security(data))
            args = invoke.call_args.args[0]
            self.assertEqual(args[0], '/usr/bin/systemd-run')
            self.assertIn('CapabilityBoundingSet=CAP_NET_ADMIN', args)
            self.assertIn('ProtectSystem=strict', args)
            self.assertNotIn('192.0.2.10', args)
            self.assertEqual(json.loads(invoke.call_args.kwargs['input']), data)
            self.assertIs(False, invoke.call_args.kwargs['shell'])
            self.assertEqual(args[-1], broker.HOST_HELPER)

    def test_ubuntu_automatic_updates_opt_in_only(self):
        with patch.object(guard.platform, 'freedesktop_os_release', return_value={'ID': 'ubuntu'}), patch.object(guard.os, 'access', return_value=True):
            self.assertTrue(self.request('updates')['updates'])
        text = self.files[guard.APT]
        self.assertIn('Unattended-Upgrade::Automatic-Reboot "false"', text)
        self.assertIn('-security', text)
        self.assertIn((guard.SYSTEMCTL, 'enable', '--now', *guard.TIMERS), self.calls)
        self.assertFalse(self.current)

    def test_missing_packages_and_existing_policy_protected(self):
        with patch.object(guard.platform, 'freedesktop_os_release', return_value={'ID': 'ubuntu'}), patch.object(guard.os, 'access', return_value=False):
            with self.assertRaises(guard.PolicyError):
                self.request('updates')
        self.files[guard.APT] = 'site settings'
        with patch.object(guard.platform, 'freedesktop_os_release', return_value={'ID': 'ubuntu'}), patch.object(guard.os, 'access', return_value=True):
            with self.assertRaises(guard.PolicyError):
                self.request('updates')
        self.assertEqual(self.files[guard.APT], 'site settings')


if __name__ == '__main__':
    unittest.main()
