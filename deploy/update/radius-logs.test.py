#!/usr/bin/env python3
"""No live logs or commands: classifier, bounded reads and broker contract tests."""
import contextlib
import datetime
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('radius_logs', Path(__file__).with_name('radius-logs.py'))
logs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(logs)
UTC = datetime.timezone.utc
NOW = datetime.datetime(2026, 12, 15, 12, tzinfo=UTC)


class SafeProjection(unittest.TestCase):
    def test_known_records_have_only_fixed_messages_and_numeric_peers(self):
        records = [
            ('Info: Ready to process requests', 'daemon_ready', None),
            ('Info: Exiting normally', 'daemon_stopped', None),
            ('WARNING: Ignoring request to auth address * port 1812 bound to server nexus from unknown client 192.0.2.9 port 12345 proto udp', 'daemon_unknown_client', '192.0.2.9'),
            ('Error: Received packet from 2001:db8::1 with invalid Message-Authenticator! (Shared secret is incorrect.)', 'daemon_bad_message_authenticator', '2001:db8::1'),
            ('Error: Failed binding to auth address * port 1812 bound to server nexus: Address already in use', 'daemon_bind_failed', None),
            ('Error: Failed to instantiate module PRIVATE', 'daemon_configuration_error', None),
            ("nexus-freeradius.service: Failed with result 'exit-code'.", 'daemon_service_failed', None),
            ('rlm_rest (nexus_rest): Connection failed: PRIVATE', 'daemon_policy_unavailable', None),
        ]
        for message, code, peer in records:
            with self.subTest(code=code):
                value = logs.event(message, logs.utc(NOW), 'freeradius_file', 12)
                self.assertEqual(value['code'], code)
                self.assertEqual(value.get('nas_ip'), peer)
                self.assertEqual(value['message'], logs.CODES[code][1])
                self.assertNotIn('PRIVATE', json.dumps(value))
                self.assertEqual(set(value['details']), {'source'})

    def test_unrecognized_credentials_never_become_operational_facts_or_raw_hashes(self):
        for message in [
            'User-Password = "Ready to process requests"',
            'Info: User-Name = "Ignoring request from unknown client 192.0.2.9 port 1234"',
            'Auth: Login incorrect: [PRIVATE/PRIVATE] unknown client 192.0.2.9',
            'Info: authentication response contains invalid Message-Authenticator PRIVATE',
            'Info: User-Name = "Caught signal 9"',
            'Info: PRIVATE\x00Ready to process requests',
            'PRIVATE' * 2000,
        ]:
            with self.subTest(message=message[:30]):
                value = logs.event(message, logs.utc(NOW), 'freeradius_file', 12)
                self.assertEqual(value['code'], 'daemon_message_hidden')
                self.assertNotIn('nas_ip', value)
                self.assertNotIn('PRIVATE', json.dumps(value))
        first = logs.event('password=PRIVATE-A', logs.utc(NOW), 'freeradius_file', 12)
        second = logs.event('password=PRIVATE-B', logs.utc(NOW), 'freeradius_file', 12)
        self.assertEqual(first['id'], second['id'], 'IDs do not fingerprint unknown raw content')
        self.assertEqual(logs.classify('ERROR: password=PRIVATE'), ('daemon_error_hidden', None))

    def test_journal_exact_unit_timestamp_and_future_guards(self):
        def line(message, moment=NOW, **extra):
            return json.dumps({'_SYSTEMD_UNIT': logs.UNIT, '__REALTIME_TIMESTAMP': str(int(moment.timestamp() * 1000000)),
                               '__MONOTONIC_TIMESTAMP': '123456', 'MESSAGE': message, **extra}).encode()
        content = b'\n'.join([
            line('Ready to process requests'),
            line('PRIVATE', _SYSTEMD_UNIT='other.service'),
            line('PRIVATE', _SYSTEMD_UNIT=None, UNIT='other.service'),
            line('PRIVATE', NOW + datetime.timedelta(hours=1)),
            line('Exiting normally', _SYSTEMD_UNIT='init.scope', UNIT=logs.UNIT),
            line(['PRIVATE']), b'not json',
        ])
        with patch.object(logs, 'journal_bytes', return_value=(content, False)):
            values, truncated, hidden = logs.read_journal(NOW - datetime.timedelta(hours=24))
        self.assertEqual([value['code'] for value in values], ['daemon_ready', 'daemon_stopped'])
        self.assertFalse(truncated)
        self.assertEqual(hidden, 4)
        self.assertNotIn('PRIVATE', json.dumps(values))

    def test_snapshot_reports_missing_unreadable_and_truncation_without_error_text(self):
        events = [logs.event('Ready to process requests', logs.utc(NOW), 'freeradius_file', index) for index in range(110)]
        with patch.object(logs, 'read_file', return_value=(events, False, 3)), patch.object(logs, 'read_journal', side_effect=PermissionError('PRIVATE /etc/environment')):
            value = logs.snapshot()
        self.assertEqual(len(value['events']), 100)
        self.assertTrue(value['coverage']['truncated'])
        self.assertEqual(value['coverage']['file'], 'available')
        self.assertEqual(value['coverage']['journal'], 'unavailable')
        self.assertNotIn('PRIVATE', json.dumps(value))
        with patch.object(logs, 'read_file', side_effect=FileNotFoundError('PRIVATE')), patch.object(logs, 'read_journal', return_value=([], False, 0)):
            self.assertEqual(logs.snapshot()['coverage']['file'], 'missing')

    def test_install_and_refresh_keep_reader_in_fixed_trusted_manifest(self):
        root = Path(__file__).parent
        self.assertIn('radius-logs.py', (root / 'install-update.sh').read_text())
        self.assertIn("'radius-logs.py'", (root / 'accel-radius-update.mjs').read_text())
        unit = (root / 'nexus-radius-update-broker.service').read_text()
        self.assertIn('CapabilityBoundingSet=\n', unit)
        self.assertNotIn('SupplementaryGroups=', unit)


@unittest.skipUnless(sys.platform == 'linux', 'Real openat/nofollow and subprocess bounds require Linux')
class LinuxReader(unittest.TestCase):
    @contextlib.contextmanager
    def physical_tree(self):
        with tempfile.TemporaryDirectory(prefix='nexus-radius-native-log-') as temporary:
            root = Path(temporary)
            target = root / 'var/log/freeradius/radius.log'
            target.parent.mkdir(parents=True)
            target.write_bytes(b'first\nsecond\n')
            target.chmod(0o644)
            actual_open, actual_stat = os.open, os.fstat
            def fixed_open(path, flags, *args, **kwargs):
                return actual_open(root if path == '/' else path, flags, *args, **kwargs)
            def root_stat(descriptor):
                value = list(actual_stat(descriptor))
                value[4], value[5] = 0, 0
                return os.stat_result(value)
            with patch.object(logs.os, 'open', side_effect=fixed_open), patch.object(logs.os, 'fstat', side_effect=root_stat):
                yield root, target

    def test_actual_regular_file_tail_and_symlink_rejections(self):
        with self.physical_tree() as (root, target):
            self.assertEqual(logs.safe_tail(daemon_uid=110, syslog_gid=104)[0], b'first\nsecond\n')
            target.unlink()
            target.symlink_to(root / 'var/log/freeradius')
            with self.assertRaises(OSError):
                logs.safe_tail(daemon_uid=110, syslog_gid=104)
        with self.physical_tree() as (root, target):
            source = target.parent
            source.rename(source.with_name('moved'))
            source.symlink_to(source.with_name('moved'), target_is_directory=True)
            with self.assertRaises(OSError):
                logs.safe_tail(daemon_uid=110, syslog_gid=104)

    def test_real_hardlink_permissions_devices_and_maximum_tail(self):
        with self.physical_tree() as (root, target):
            os.link(target, target.with_name('linked'))
            with self.assertRaises(ValueError):
                logs.safe_tail(daemon_uid=110, syslog_gid=104)
            target.with_name('linked').unlink()
            target.chmod(0o666)
            with self.assertRaises(ValueError):
                logs.safe_tail(daemon_uid=110, syslog_gid=104)
            target.chmod(0o644)
            target.write_bytes(b'x' * logs.MAX_BYTES + b'\nlast\n')
            content, start, truncated, _ = logs.safe_tail(daemon_uid=110, syslog_gid=104)
            self.assertEqual(content, b'last\n')
            self.assertTrue(truncated)
            self.assertGreater(start, 0)
            target.unlink()
            os.mkfifo(target)
            with self.assertRaises(ValueError):
                logs.safe_tail(daemon_uid=110, syslog_gid=104)

    def test_fixed_journal_argv_has_no_caller_input_and_output_is_bounded(self):
        actual_popen = subprocess.Popen
        calls = []
        def fake(argv, **kwargs):
            calls.append((argv, kwargs))
            return actual_popen([sys.executable, '-c', 'import sys;sys.stdout.buffer.write(b"x"*400000);sys.stdout.flush()'], **kwargs)
        with patch.object(logs.subprocess, 'Popen', side_effect=fake):
            content, truncated = logs.journal_bytes()
        self.assertTrue(truncated)
        self.assertLessEqual(len(content), logs.MAX_BYTES)
        self.assertEqual(calls[0][0][0], '/usr/bin/journalctl')
        self.assertIn('--unit=nexus-freeradius.service', calls[0][0])
        self.assertFalse(calls[0][1]['shell'])
        self.assertEqual(calls[0][1]['stderr'], subprocess.DEVNULL)

    def test_stalled_journal_is_killed_at_deadline(self):
        actual_popen = subprocess.Popen
        processes = []
        def fake(_argv, **kwargs):
            child = actual_popen([sys.executable, '-c', 'import time;time.sleep(10)'], **kwargs)
            processes.append(child)
            return child
        with patch.object(logs.subprocess, 'Popen', side_effect=fake):
            with self.assertRaises(TimeoutError):
                logs.journal_bytes(timeout=0.03)
        self.assertIsNotNone(processes[0].poll())


if __name__ == '__main__':
    unittest.main()
