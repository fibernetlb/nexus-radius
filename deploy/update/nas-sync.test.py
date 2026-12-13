#!/usr/bin/env python3
"""Synthetic NAS-client validation and rollback checks; no production access."""
import ast
import contextlib
import hashlib
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
if sys.platform == 'linux':
    spec = importlib.util.spec_from_file_location('nas_sync', Path(__file__).with_name('nas-sync.py'))
    sync = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sync)


@unittest.skipUnless(sys.platform == 'linux', 'Linux file ownership and config isolation')
class NasSync(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='nexus-nas-synthetic-')
        self.parent = Path(self.temporary.name)
        self.radius = self.parent / 'freeradius'
        self.radius.mkdir(mode=0o750)
        (self.radius / 'clients.conf').write_bytes(b'old clients\n')
        (self.radius / 'radiusd.conf').write_bytes(b'synthetic daemon config\n')
        (self.radius / 'mods-available').mkdir()
        (self.radius / 'mods-enabled').mkdir()
        (self.radius / 'mods-available' / 'nexus_rest').write_bytes(b'preserve rest module\n')
        (self.radius / 'mods-enabled' / 'nexus_rest').symlink_to('../mods-available/nexus_rest')
        self.calls = []
        self.options = {'radius': self.radius, 'group': os.getgid(), 'owner': os.getuid(), 'validate': self.validate, 'activate': self.activate}

    def tearDown(self):
        self.temporary.cleanup()

    def validate(self, stage):
        self.calls.append('validate')
        self.assertEqual((self.radius / 'clients.conf').read_bytes(), b'old clients\n')
        self.assertEqual((stage / 'clients.conf').read_bytes(), b'new clients\n')
        self.assertEqual((stage / 'mods-enabled' / 'nexus_rest').read_bytes(), b'preserve rest module\n')
        self.assertTrue((stage / 'mods-enabled' / 'nexus_rest').resolve().is_relative_to(stage))

    def activate(self):
        self.calls.append('activate')

    def test_candidate_is_validated_before_atomic_replace_and_only_clients_changes(self):
        self.assertTrue(sync.apply_clients(b'new clients\n', **self.options))
        self.assertEqual(self.calls, ['validate', 'activate'])
        self.assertEqual((self.radius / 'clients.conf').read_bytes(), b'new clients\n')
        self.assertEqual((self.radius / 'radiusd.conf').read_bytes(), b'synthetic daemon config\n')
        self.assertEqual((self.radius / 'mods-enabled' / 'nexus_rest').read_bytes(), b'preserve rest module\n')
        self.assertEqual(sorted(path.name for path in self.parent.iterdir()), ['freeradius'])
        self.assertEqual((self.radius / 'clients.conf').stat().st_mode & 0o777, 0o640)

    def test_validation_failure_never_replaces_live_clients_or_restarts(self):
        def invalid(_):
            raise subprocess.CalledProcessError(1, ['synthetic validator'])
        self.options['validate'] = invalid
        with self.assertRaises(subprocess.CalledProcessError):
            sync.apply_clients(b'new clients\n', **self.options)
        self.assertEqual((self.radius / 'clients.conf').read_bytes(), b'old clients\n')
        self.assertEqual(self.calls, [])

    def test_restart_failure_restores_exact_old_clients_and_reactivates(self):
        def fail_once():
            self.calls.append('activate')
            if self.calls.count('activate') == 1:
                raise OSError('synthetic activation failure')
            self.assertEqual((self.radius / 'clients.conf').read_bytes(), b'old clients\n')
        self.options['activate'] = fail_once
        with self.assertRaisesRegex(sync.SyncError, '^activation_failed_rolled_back$'):
            sync.apply_clients(b'new clients\n', **self.options)
        self.assertEqual(self.calls, ['validate', 'activate', 'activate'])
        self.assertEqual((self.radius / 'clients.conf').read_bytes(), b'old clients\n')

    def test_repeated_activation_failure_is_an_explicit_operator_attention_result(self):
        self.options['activate'] = lambda: (_ for _ in ()).throw(OSError('synthetic private error'))
        with self.assertRaisesRegex(sync.SyncError, '^rollback_failed$'):
            sync.apply_clients(b'new clients\n', **self.options)
        self.assertEqual((self.radius / 'clients.conf').read_bytes(), b'old clients\n')

    def test_failed_file_restore_retains_protected_previous_clients_for_recovery(self):
        original = sync.replace_file
        def fail_restore(source, destination):
            if source.name.startswith('.clients-rollback-'):
                raise OSError('synthetic restore error')
            return original(source, destination)
        self.options['activate'] = lambda: (_ for _ in ()).throw(OSError('synthetic activation error'))
        with patch.object(sync, 'replace_file', fail_restore):
            with self.assertRaisesRegex(sync.SyncError, '^rollback_failed$'):
                sync.apply_clients(b'new clients\n', **self.options)
        backups = list(self.radius.glob('.clients-rollback-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), b'old clients\n')
        self.assertEqual(backups[0].stat().st_mode & 0o777, 0o640)

    def test_noop_requires_post_activation_marker_and_unchanged_file(self):
        self.assertFalse(sync.apply_clients(b'old clients\n', already_applied=True, **self.options))
        self.assertEqual(self.calls, [])
        self.options['validate'] = lambda _: self.calls.append('validate')
        self.assertTrue(sync.apply_clients(b'old clients\n', already_applied=False, **self.options))
        self.assertEqual(self.calls, ['validate', 'activate'])

    def test_unchanged_clients_recover_inactive_service_by_validating_and_restarting(self):
        config = b'old clients\n'
        fingerprint = hashlib.sha256(config).hexdigest()
        with patch.object(sync, 'command', side_effect=subprocess.CalledProcessError(3, ['synthetic inactive'])):
            current = sync.activation_is_current(fingerprint, {'clients_sha256': fingerprint})
        self.assertFalse(current)
        self.options['validate'] = lambda _: self.calls.append('validate')
        self.assertTrue(sync.apply_clients(config, already_applied=current, **self.options))
        self.assertEqual(self.calls, ['validate', 'activate'])
        with patch.object(sync, 'command') as active:
            self.assertTrue(sync.activation_is_current(fingerprint, {'clients_sha256': fingerprint}))
            active.assert_called_once()

    def test_environment_uses_actual_internal_bind_address_and_rejects_non_loopback(self):
        prefix = 'RADIUS_API_TOKEN=' + 'a' * 64 + '\nINTERNAL_PORT=8081\n'
        with patch.object(sync, 'trusted'), patch.object(sync, 'read_trusted', return_value=(prefix + 'INTERNAL_BIND_ADDRESS=::1\n').encode()):
            _, host, port = sync.environment()
            self.assertEqual((host, port), ('::1', 8081))
        with patch.object(sync, 'trusted'), patch.object(sync, 'read_trusted', return_value=(prefix + 'INTERNAL_BIND_ADDRESS=192.0.2.1\n').encode()):
            with self.assertRaisesRegex(sync.SyncError, '^invalid_environment$'):
                sync.environment()

    def test_external_symlink_is_rejected_without_writing_live_files(self):
        (self.radius / 'external').symlink_to(self.parent)
        with self.assertRaises(sync.SyncError):
            sync.apply_clients(b'new clients\n', **self.options)
        self.assertEqual((self.radius / 'clients.conf').read_bytes(), b'old clients\n')
        self.assertEqual(self.calls, [])

    def test_existing_shared_cli_lock_is_not_removed(self):
        lock = self.parent / 'shared-lock'
        lock.mkdir()
        with self.assertRaisesRegex(sync.SyncError, '^busy$'):
            with sync.exclusive(lock):
                self.fail('the lock must be exclusive')
        self.assertTrue(lock.is_dir())
        lock.rmdir()
        with sync.exclusive(lock):
            self.assertTrue(lock.is_dir())
        self.assertFalse(lock.exists())

    def test_group_writable_clients_are_rejected_before_staging(self):
        (self.radius / 'clients.conf').chmod(0o660)
        with self.assertRaises(sync.SyncError):
            sync.apply_clients(b'new clients\n', **self.options)
        self.assertEqual((self.radius / 'clients.conf').read_bytes(), b'old clients\n')
        self.assertEqual(self.calls, [])

    def test_errors_never_print_secret_exception_values_or_tracebacks(self):
        for error in (ValueError('synthetic-private-secret'), sync.SyncError('synthetic-private-secret'), sync.SyncError('invalid_clients')):
            output, diagnostic = io.StringIO(), io.StringIO()
            with patch.object(sync, 'main', side_effect=error), contextlib.redirect_stdout(output), contextlib.redirect_stderr(diagnostic):
                self.assertEqual(sync.entrypoint(), 1)
            self.assertNotIn('synthetic-private-secret', output.getvalue() + diagnostic.getvalue())
            self.assertEqual(diagnostic.getvalue(), '')
            self.assertIn(output.getvalue().strip(), ('{"error":"sync_failed"}', '{"error":"invalid_clients"}'))

    def test_strict_ip_secret_escaping_and_stable_order(self):
        clients = [{'ip': '192.0.2.2', 'secret': 's"\\$%two'}, {'ip': '192.0.2.1', 'secret': 'one secret'}]
        config = sync.render_clients(clients, 'local-diagnostic')
        self.assertEqual(config, sync.render_clients(list(reversed(clients)), 'local-diagnostic'))
        self.assertIn(b'ipaddr = 127.0.0.1\n secret = "local-diagnostic"', config)
        self.assertIn(b'"s\\"\\\\\\$\\%two"', config)
        self.assertLess(config.index(b'192.0.2.1'), config.index(b'192.0.2.2'))
        for invalid in ([{'ip': '1.2.3.4\n include evil', 'secret': 'x'}], [{'ip': '192.0.2.1', 'secret': 'x\nsecret'}], [{'ip': '192.0.2.1', 'secret': 'x', 'command': 'id'}], [clients[0], clients[0]]):
            with self.assertRaises(sync.SyncError):
                sync.render_clients(invalid)

    def test_helper_accepts_no_cli_parameters_or_database_operations(self):
        source = Path(__file__).with_name('nas-sync.py').read_text()
        ast.parse(source)
        for forbidden in ('sqlite3', '/opt/accel-radius', 'shell=True', 'RADIUS_SHARED_SECRET'):
            self.assertNotIn(forbidden, source)


if __name__ == '__main__':
    unittest.main()
