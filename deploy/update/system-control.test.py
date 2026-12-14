#!/usr/bin/env python3
"""Mock-only service/power checks. Never invokes host systemctl."""
import contextlib
import copy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import socketserver
import sys
import tempfile
import types
import unittest
from unittest.mock import patch
import uuid

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('system_control', Path(__file__).with_name('system-control.py'))
control = importlib.util.module_from_spec(spec)
spec.loader.exec_module(control)

# Pure broker queue tests run on Windows too; kernel peer/Unix socket checks
# remain real Linux-only tests in broker.test.py. No emulated peer is trusted.
broker_spec = importlib.util.spec_from_file_location('system_broker_unit', Path(__file__).with_name('update-broker.py'))
broker = importlib.util.module_from_spec(broker_spec)
stubs = {} if sys.platform == 'linux' else {'fcntl': types.SimpleNamespace(), 'pwd': types.SimpleNamespace()}
unix_stub = contextlib.nullcontext() if sys.platform == 'linux' else patch.object(socketserver, 'UnixStreamServer', type('UnusedUnixServer', (), {}), create=True)
with patch.dict(sys.modules, stubs), unix_stub:
    broker_spec.loader.exec_module(broker)


class FixedSystemActions(unittest.TestCase):
    def setUp(self):
        self.no_host = patch.object(control.subprocess, 'run', side_effect=AssertionError('Host subprocess forbidden in tests'))
        self.no_host.start()
        self.addCleanup(self.no_host.stop)
        self.calls = []

    def execute(self, argv, **options):
        self.calls.append((argv, options))
        return types.SimpleNamespace(returncode=0, stdout=b'ActiveState=active\n')

    def test_restart_uses_fixed_unit_absolute_argv_and_active_verification(self):
        result = control.fixed_action('restart-radius', self.execute)
        self.assertEqual([argv for argv, _ in self.calls], [
            ['/usr/bin/systemctl', 'restart', 'nexus-freeradius.service'],
            ['/usr/bin/systemctl', 'is-active', '--quiet', 'nexus-freeradius.service']])
        self.assertEqual(result['outcome'], 'complete')
        self.assertTrue(result['service_verified'])
        for _, options in self.calls:
            self.assertIs(options['shell'], False)
            self.assertEqual(options['env'], {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'})
            self.assertIs(options['close_fds'], True)
            self.assertLessEqual(options['timeout'], 30)

    def test_power_is_requested_only_with_fixed_no_block_arguments(self):
        for action, operation in [('reboot', 'reboot'), ('shutdown', 'poweroff')]:
            self.calls.clear()
            result = control.fixed_action(action, self.execute)
            self.assertEqual(self.calls[0][0], ['/usr/bin/systemctl', '--no-block', operation])
            self.assertEqual(result['outcome'], 'requested')
            self.assertIs(result['power_observed'], False)
            self.assertIs(result['service_verified'], False)

    def test_unknown_action_and_invalid_uuid_never_execute(self):
        for action in ['shell', 'restart nginx', '../reboot', 'reboot;id', None]:
            with self.assertRaises(control.ControlError):
                control.fixed_action(action, self.execute)
        for identifier in ['../root', str(uuid.uuid4()).upper(), '0' * 36, None]:
            with self.assertRaises(control.ControlError):
                control.validate(identifier, 'reboot')
        self.assertEqual(self.calls, [])

    def test_status_is_observed_from_fixed_show_and_discards_private_output(self):
        value = control.service_status(self.execute)
        self.assertEqual(self.calls[0][0], ['/usr/bin/systemctl', 'show', '--property=ActiveState', 'nexus-freeradius.service'])
        self.assertEqual(value['radius_state'], 'active')
        def malformed(*_args, **_options):
            return types.SimpleNamespace(returncode=0, stdout=b'ActiveState=/root/PRIVATE\nsecret=PRIVATE\n')
        unknown = control.service_status(malformed)
        self.assertEqual(unknown, {'radius_state': 'unknown', 'observed_at': None})
        self.assertNotIn('PRIVATE', json.dumps(unknown))

    def test_failed_restart_or_unverified_active_state_never_claims_completion(self):
        calls = 0
        def inactive(*_args, **_options):
            nonlocal calls
            calls += 1
            return types.SimpleNamespace(returncode=0 if calls == 1 else 3, stdout=b'PRIVATE')
        with self.assertRaisesRegex(control.ControlError, '^command_failed$'):
            control.fixed_action('restart-radius', inactive)
        def timeout(*_args, **_options):
            raise subprocess.TimeoutExpired('PRIVATE /root/path', 1)
        with self.assertRaisesRegex(control.ControlError, '^interrupted$'):
            control.fixed_action('shutdown', timeout)

    def test_idempotent_journal_is_durable_before_action_and_never_executes_uuid_twice(self):
        saved = {'schema': 1, 'jobs': []}
        events = []
        @contextlib.contextmanager
        def locked(*_args):
            events.append('lock')
            lease = {'retain': False}
            yield lease
            if lease['retain']:
                events.append('retained-until-boot')
        def write(_path, value):
            nonlocal saved
            saved = copy.deepcopy(control.validate_journal(value))
            events.append(saved['jobs'][-1]['outcome'])
        def run(argv, **options):
            events.append('command')
            self.assertEqual(saved['jobs'][-1]['outcome'], 'executing')
            return self.execute(argv, **options)
        identifier = str(uuid.uuid4())
        with patch.object(control, 'trusted_directory'), patch.object(control, 'exclusive', locked), patch.object(control, 'read_journal', side_effect=lambda *_: copy.deepcopy(saved)), patch.object(control, 'write_journal', side_effect=write):
            first = control.run_action(identifier, 'reboot', execute=run)
            retry = control.run_action(identifier, 'reboot', execute=run)
            self.assertEqual(first, retry)
            self.assertEqual(len(self.calls), 1)
            self.assertLess(events.index('executing'), events.index('command'))
            self.assertIn('retained-until-boot', events)
            with self.assertRaisesRegex(control.ControlError, '^request_conflict$'):
                control.run_action(identifier, 'shutdown', execute=run)

    def test_interrupted_durable_intent_is_not_reexecuted_and_history_does_not_evict(self):
        identifier = str(uuid.uuid4())
        job = {'id': identifier, 'action': 'shutdown', 'outcome': 'executing', 'radius_state': 'unknown', 'service_verified': False, 'power_observed': False, 'error': None, 'started_at': control.now(), 'finished_at': None}
        saved = {'schema': 1, 'jobs': [job]}
        @contextlib.contextmanager
        def locked(*_args):
            yield
        with patch.object(control, 'trusted_directory'), patch.object(control, 'exclusive', locked), patch.object(control, 'read_journal', side_effect=lambda *_: copy.deepcopy(saved)), patch.object(control, 'write_journal'):
            result = control.run_action(identifier, 'shutdown', execute=self.execute)
            self.assertEqual(result['outcome'], 'failed')
            self.assertEqual(result['error'], 'interrupted')
            self.assertEqual(self.calls, [])
            saved['jobs'] = [{**job, 'id': str(uuid.uuid4()), 'outcome': 'failed', 'error': 'interrupted', 'finished_at': control.now()} for _ in range(64)]
            with self.assertRaisesRegex(control.ControlError, '^history_full$'):
                control.run_action(str(uuid.uuid4()), 'reboot', execute=self.execute)

    def test_timeout_retains_lease_before_power_dispatch_and_uncertain_restart_never_retries(self):
        for action in ['reboot', 'shutdown', 'restart-radius']:
            saved = {'schema': 1, 'jobs': []}
            leases, dispatched = [], []
            @contextlib.contextmanager
            def locked(*_args):
                lease = {'retain': False}
                leases.append(lease)
                yield lease
            def write(_path, value):
                nonlocal saved
                saved = copy.deepcopy(control.validate_journal(value))
            def timeout(*_args, **_options):
                dispatched.append(action)
                self.assertEqual(saved['jobs'][-1]['outcome'], 'executing')
                if action in ('reboot', 'shutdown'):
                    self.assertTrue(leases[-1]['retain'], 'Power lease must be retained before contacting PID 1')
                raise subprocess.TimeoutExpired('synthetic fixed command', 1)
            identifier = str(uuid.uuid4())
            with patch.object(control, 'trusted_directory'), patch.object(control, 'exclusive', locked), patch.object(control, 'read_journal', side_effect=lambda *_: copy.deepcopy(saved)), patch.object(control, 'write_journal', side_effect=write):
                result = control.run_action(identifier, action, execute=timeout)
                self.assertEqual(result['outcome'], 'failed')
                self.assertEqual(result['error'], 'interrupted')
                self.assertTrue(leases[-1]['retain'])
                self.assertEqual(control.run_action(identifier, action, execute=timeout), result)
                self.assertEqual(dispatched, [action])

    def test_journal_rejects_power_completion_and_private_or_duplicate_fields(self):
        job = {'id': str(uuid.uuid4()), 'action': 'reboot', 'outcome': 'complete', 'radius_state': 'active', 'service_verified': True, 'power_observed': False, 'error': None, 'started_at': control.now(), 'finished_at': control.now()}
        for value in [{'schema': 1, 'jobs': [job]}, {'schema': 1, 'jobs': [{**job, 'outcome': 'requested', 'service_verified': False, 'path': '/root/private'}]}]:
            with self.assertRaises(control.ControlError):
                control.validate_journal(value)

    def test_installer_and_verified_refresh_manifest_include_root_owned_helper(self):
        root = Path(__file__).parent
        self.assertIn('system-control.py', (root / 'install-update.sh').read_text())
        self.assertIn("'system-control.py'", (root / 'accel-radius-update.mjs').read_text())
        self.assertIn('install -m 0644 -o root -g root', (root / 'install-update.sh').read_text())
        worker = (root / 'nexus-radius-update-worker.service').read_text()
        self.assertIn('NoNewPrivileges=true', worker)


class BrokerQueueOnly(unittest.TestCase):
    def setUp(self):
        self.saved = {'config.json': {'schema': 1, 'repository': 'example/radius', 'mode': 'check'},
                      'package.json': {'version': '1.0.1'}}
        self.alive, self.cli_busy, self.starts = False, False, 0
        @contextlib.contextmanager
        def lock(_control):
            yield
        self.patches = [patch.object(broker.Control, 'lock', lock),
                        patch.object(broker, 'trusted_json', side_effect=lambda path, _owner=0, fallback=None, **_kw: copy.deepcopy(self.saved.get(Path(path).name, fallback))),
                        patch.object(broker, 'atomic_json', side_effect=lambda path, value: self.saved.__setitem__(Path(path).name, copy.deepcopy(value))),
                        patch.object(broker.os.path, 'lexists', side_effect=lambda _path: self.cli_busy),
                        patch.object(broker.subprocess, 'run', side_effect=AssertionError('Host subprocess forbidden'))]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)
        self.control = broker.Control(Path('/virtual/state'), Path('/virtual/config.json'), Path('/virtual/package.json'), Path('/virtual/shared-lock'),
                                      launch=self.launch, active=lambda: self.alive,
                                      system_probe=lambda: {'radius_state': 'active', 'observed_at': broker.now()})

    def launch(self):
        self.starts += 1
        self.alive = True

    def submit(self, action='restart-radius', identifier=None):
        return self.control.system_submit({'request_id': identifier or str(uuid.uuid4()), 'action': action, 'confirm': True})

    @staticmethod
    def result(identifier, action, outcome=None, **extra):
        complete = action == 'restart-radius'
        return {'id': identifier, 'action': action, 'outcome': outcome or ('complete' if complete else 'requested'),
                'radius_state': 'active' if complete else 'unknown', 'service_verified': complete,
                'power_observed': False, 'error': None, 'started_at': broker.now(), 'finished_at': broker.now(), **extra}

    def test_replay_conflicts_and_global_maintenance_contention(self):
        identifier = str(uuid.uuid4())
        first = self.submit(identifier=identifier)
        self.assertEqual(first['job']['status'], 'queued')
        self.assertEqual(self.submit(identifier=identifier)['job']['id'], identifier)
        self.assertEqual(self.starts, 1)
        for invoke in [lambda: self.submit('reboot', identifier), lambda: self.control.submit('check', {'request_id': str(uuid.uuid4())}), lambda: self.control.nas_submit({'request_id': str(uuid.uuid4())})]:
            with self.assertRaises(broker.PublicError) as failure:
                invoke()
            self.assertEqual(failure.exception.status, 409)
        broker.system_worker(self.control, execute=self.result)
        self.alive = False
        for invoke in [lambda: self.control.submit('check', {'request_id': identifier}), lambda: self.control.nas_submit({'request_id': identifier})]:
            with self.assertRaises(broker.PublicError) as failure:
                invoke()
            self.assertEqual(failure.exception.code, 'request_conflict')

    def test_restart_completion_and_power_requested_are_distinct(self):
        for action in ['restart-radius', 'reboot', 'shutdown']:
            self.alive = False
            self.submit(action)
            broker.system_worker(self.control, execute=self.result)
            self.alive = False
            value = self.control.system_status()
            self.assertEqual(value['job']['status'], 'complete' if action == 'restart-radius' else 'requested')
            self.assertEqual(value['job']['service_verified'], action == 'restart-radius')
            self.assertIs(value['job']['power_observed'], False)

    def test_interrupted_queued_system_request_is_not_recovered_automatically(self):
        identifier = str(uuid.uuid4())
        self.submit('shutdown', identifier)
        self.alive = False
        self.control.recover()
        value = self.submit('shutdown', identifier)
        self.assertEqual(value['job']['stage'], 'interrupted')
        self.assertEqual(self.starts, 1)
        self.assertIn('unknown', value['job']['message'])

    def test_unknown_fields_missing_confirmation_and_standalone_lock_fail_closed(self):
        base = {'request_id': str(uuid.uuid4()), 'action': 'reboot', 'confirm': True}
        for payload in [{**base, 'confirm': False}, {**base, 'unit': 'nginx'}, {**base, 'action': 'shell'}, {**base, 'host': '192.0.2.1'}]:
            with self.assertRaises(broker.PublicError) as failure:
                self.control.system_submit(payload)
            self.assertEqual(failure.exception.status, 400)
        self.cli_busy = True
        with self.assertRaises(broker.PublicError) as failure:
            self.submit()
        self.assertEqual(failure.exception.code, 'busy')
        self.assertEqual(self.starts, 0)

    def test_worker_rejects_false_power_completion_private_results_and_late_lock(self):
        self.submit('reboot')
        broker.system_worker(self.control, execute=lambda identifier, action: self.result(identifier, action, 'complete', service_verified=True))
        self.alive = False
        self.assertEqual(self.control.system_status()['job']['status'], 'failed')
        self.submit()
        broker.system_worker(self.control, execute=lambda identifier, action: self.result(identifier, action, secret='PRIVATE /root/private'))
        self.alive = False
        value = self.control.system_status()
        self.assertEqual(value['job']['status'], 'failed')
        self.assertNotIn('PRIVATE', json.dumps(value))
        self.submit()
        self.cli_busy = True
        broker.system_worker(self.control, execute=lambda *_: self.fail('Locked worker executed'))
        self.assertEqual(self.control.system_journal()['jobs'][-1]['error'], 'busy')

    def test_bounded_system_history_does_not_forget_old_request_ids(self):
        row = {'id': str(uuid.uuid4()), 'action': 'reboot', 'status': 'failed', 'stage': 'failed', 'error': 'command_failed', 'service_verified': False, 'power_observed': False, 'started_at': broker.now(), 'finished_at': broker.now()}
        self.saved['system-jobs.json'] = {'schema': 1, 'jobs': [{**row, 'id': str(uuid.uuid4())} for _ in range(64)]}
        with self.assertRaises(broker.PublicError) as failure:
            self.submit()
        self.assertEqual(failure.exception.code, 'history_full')
        self.assertEqual(len(self.saved['system-jobs.json']['jobs']), 64)


@unittest.skipUnless(sys.platform == 'linux', 'Linux file modes and shared mkdir lock')
class PhysicalSystemState(unittest.TestCase):
    def test_uncertain_power_timeout_keeps_actual_fixture_lock(self):
        with tempfile.TemporaryDirectory(prefix='nexus-system-timeout-') as temporary:
            root = Path(temporary)
            state, lock = root / 'state', root / 'shared-lock'
            state.mkdir(mode=0o700)
            def timeout(*_args, **_options):
                raise subprocess.TimeoutExpired('synthetic fixed command', 1)
            identifier = str(uuid.uuid4())
            result = control.run_action(identifier, 'shutdown', state, lock, os.getuid(), timeout)
            self.assertEqual(result['error'], 'interrupted')
            self.assertTrue(lock.is_dir())
            self.assertEqual(control.run_action(identifier, 'shutdown', state, lock, os.getuid(), timeout), result)

    def test_accepted_power_keeps_shared_lock_until_boot_but_terminal_replay_is_safe(self):
        with tempfile.TemporaryDirectory(prefix='nexus-system-power-') as temporary:
            root = Path(temporary)
            state, lock = root / 'state', root / 'shared-lock'
            state.mkdir(mode=0o700)
            calls = []
            def fake(argv, **_options):
                calls.append(argv)
                return types.SimpleNamespace(returncode=0, stdout=b'')
            identifier = str(uuid.uuid4())
            result = control.run_action(identifier, 'reboot', state, lock, os.getuid(), fake)
            self.assertEqual(result['outcome'], 'requested')
            self.assertTrue(lock.is_dir())
            self.assertEqual(control.run_action(identifier, 'reboot', state, lock, os.getuid(), fake), result)
            with self.assertRaisesRegex(control.ControlError, '^busy$'):
                control.run_action(str(uuid.uuid4()), 'shutdown', state, lock, os.getuid(), fake)
            self.assertEqual(len(calls), 1)

    def test_shared_lock_and_untrusted_symlinks_fail_without_commands(self):
        with tempfile.TemporaryDirectory(prefix='nexus-system-control-') as temporary:
            root = Path(temporary)
            state, lock = root / 'state', root / 'shared-lock'
            state.mkdir(mode=0o700)
            lock.mkdir(mode=0o700)
            with patch.object(control.subprocess, 'run', side_effect=AssertionError('Host subprocess forbidden')):
                with self.assertRaisesRegex(control.ControlError, '^busy$'):
                    control.run_action(str(uuid.uuid4()), 'reboot', state, lock, os.getuid())
                lock.rmdir()
                target = root / 'unrelated'
                target.write_text('{}')
                (state / 'system-executions.json').symlink_to(target)
                with self.assertRaises(OSError):
                    control.run_action(str(uuid.uuid4()), 'shutdown', state, lock, os.getuid())
                self.assertEqual(target.read_text(), '{}')


if __name__ == '__main__':
    unittest.main()
