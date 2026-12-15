#!/usr/bin/env python3
"""Linux integration checks using real Unix peers and independent worker processes."""
import concurrent.futures
import contextlib
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from unittest.mock import patch

sys.dont_write_bytecode = True
if sys.platform == 'linux':
    spec = importlib.util.spec_from_file_location('update_broker', Path(__file__).with_name('update-broker.py'))
    broker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(broker)


@unittest.skipUnless(sys.platform == 'linux', 'Linux SO_PEERCRED integration')
class BrokerIntegration(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='nexus-broker-')
        self.root = Path(self.temporary.name)
        self.state = self.root / 'state'
        self.state.mkdir(mode=0o700)
        self.config, self.package, self.cli_lock = [self.root / name for name in ('config.json', 'package.json', 'cli-lock')]
        broker.atomic_json(self.config, {'schema': 1, 'repository': 'example/radius', 'mode': 'check'})
        broker.atomic_json(self.package, {'version': '1.0.1'})
        broker.atomic_json(self.state / 'status.json', {'repository': 'example/radius', 'release': 'v1.0.2', 'checked_at': '2026-01-01T00:00:00Z'})
        self.starts, self.alive, self.processes = 0, False, []
        self.control = self.new_control()

    def tearDown(self):
        for process in self.processes:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)
        self.temporary.cleanup()

    def launch(self):
        self.starts += 1
        self.alive = True

    def new_control(self, launch=None, active=None):
        return broker.Control(self.state, self.config, self.package, self.cli_lock, os.getuid(), launch or self.launch, active or (lambda: self.alive))

    @contextlib.contextmanager
    def serving(self, control=None, allowed_uid=None):
        path = self.root / ('socket-' + uuid.uuid4().hex[:8])
        server = broker.Server(path, control or self.control, os.getuid() if allowed_uid is None else allowed_uid)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield path
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    def request(self, path, method='GET', endpoint='/status', payload=None):
        connection = http.client.HTTPConnection('localhost', timeout=4)
        connection.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        connection.sock.connect(str(path))
        body = None if payload is None else json.dumps(payload)
        connection.request(method, endpoint, body=body, headers={} if payload is None else {'Content-Type': 'application/json'})
        response = connection.getresponse()
        result = response.status, json.loads(response.read())
        connection.close()
        return result

    def test_kernel_peer_and_exact_safe_status_contract(self):
        with self.serving() as path:
            status, response = self.request(path)
            self.assertEqual(status, 200)
            value = response['data']
            self.assertEqual(set(value), {'supported', 'repository', 'mode', 'current_version', 'latest_version', 'last_checked', 'available', 'can_apply', 'job'})
            self.assertTrue(value['can_apply'])
            self.assertEqual(value['latest_version'], 'v1.0.2')
            self.assertEqual(self.request(path, 'POST', '/shell', {'request_id': str(uuid.uuid4())})[0], 404)
            for payload in ({'request_id': '../../etc/passwd'}, {'request_id': str(uuid.uuid4()), 'command': 'id'}, {'request_id': str(uuid.uuid4()), 'version': 'https://example.invalid/file'}):
                self.assertEqual(self.request(path, 'POST', '/apply', payload)[0], 400)

    def test_unapproved_unix_uid_is_rejected_by_kernel_credentials(self):
        with self.serving(allowed_uid=os.getuid() + 1) as path:
            if os.getuid() != 0:
                self.assertEqual(self.request(path)[0], 403)
            else:
                # Only this fixture is made traversable to prove SO_PEERCRED,
                # independently of production's stricter directory permissions.
                self.root.chmod(0o755)
                path.chmod(0o666)
                code = "import socket; s=socket.socket(socket.AF_UNIX); s.connect(" + repr(str(path)) + "); s.sendall(b'GET /status HTTP/1.1\\r\\nHost: local\\r\\n\\r\\n'); print(s.recv(4096).decode()); s.close()"
                result = subprocess.run([sys.executable, '-c', code], user=65534, group=65534, extra_groups=[], capture_output=True, text=True, timeout=4)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('403 Forbidden', result.stdout)

    def test_concurrent_posts_and_replay_after_new_broker_instance_start_exactly_one_job(self):
        identifier = str(uuid.uuid4())
        payload = {'request_id': identifier, 'version': 'v1.0.2'}
        with self.serving() as path:
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                responses = list(pool.map(lambda _: self.request(path, 'POST', '/apply', payload), range(4)))
            self.assertTrue(all(status == 202 for status, _ in responses))
            self.assertTrue(all(value['data']['job']['id'] == identifier for _, value in responses))
            self.assertEqual(self.starts, 1)
            self.assertEqual(self.request(path, 'POST', '/check', {'request_id': str(uuid.uuid4())})[0], 409)
        restarted = self.new_control()
        self.assertEqual(restarted.submit('apply', payload)['job']['id'], identifier)
        self.assertEqual(self.starts, 1)
        with self.assertRaises(broker.PublicError) as conflict:
            restarted.submit('check', {'request_id': identifier})
        self.assertEqual(conflict.exception.status, 409)
        self.assertEqual(conflict.exception.code, 'request_conflict')

    def test_standalone_cli_lock_and_changed_release_block_submissions_before_recording(self):
        self.cli_lock.mkdir()
        with self.assertRaises(broker.PublicError) as busy:
            self.control.submit('check', {'request_id': str(uuid.uuid4())})
        self.assertEqual(busy.exception.code, 'busy')
        self.cli_lock.rmdir()
        with self.assertRaises(broker.PublicError) as changed:
            self.control.submit('apply', {'request_id': str(uuid.uuid4()), 'version': 'v1.0.3'})
        self.assertEqual(changed.exception.code, 'version_changed')
        self.assertEqual(self.starts, 0)
        self.assertEqual(self.control.journal()['jobs'], [])

    def test_interrupted_worker_is_failed_safely_and_queued_clicked_job_recovers(self):
        identifier = str(uuid.uuid4())
        self.control.submit('check', {'request_id': identifier})
        self.alive = False
        restarted = self.new_control()
        restarted.recover()
        self.assertEqual(self.starts, 2)
        journal = restarted.journal()
        journal['jobs'][-1].update(status='running', stage='restarting')
        restarted.save(journal)
        self.alive = False
        value = restarted.status()['job']
        self.assertEqual(value['status'], 'failed')
        self.assertEqual(value['stage'], 'interrupted')
        self.assertEqual(value['error'], broker.PHASES['interrupted'])
        self.assertEqual(self.starts, 2)

    def test_nas_queue_is_idempotent_separate_from_updates_and_mutually_exclusive(self):
        identifier = str(uuid.uuid4())
        payload = {'request_id': identifier}
        with self.serving() as path:
            status, initial = self.request(path, endpoint='/nas/status')
            self.assertEqual(status, 200)
            self.assertEqual(set(initial['data']), {'supported', 'busy', 'can_sync', 'applied_revision', 'last_applied_at', 'job'})
            for invalid in ({'request_id': identifier, 'secret': 'never-accept-secret'}, {'request_id': identifier, 'host': '192.0.2.9'}, {'request_id': '../escape'}):
                self.assertEqual(self.request(path, 'POST', '/nas/sync', invalid)[0], 400)
            self.assertEqual(self.request(path, 'POST', '/nas/sync', payload)[0], 202)
            self.assertEqual(self.request(path, 'POST', '/nas/sync', payload)[0], 202)
            self.assertEqual(self.starts, 1)
            self.assertEqual(self.request(path, 'POST', '/check', {'request_id': str(uuid.uuid4())})[0], 409)
            self.assertFalse(self.request(path)[1]['data']['can_apply'])
            self.assertIsNone(self.request(path)[1]['data']['job'], 'NAS operations never replace the updater job')
        revision = 'a' * 64
        broker.nas_worker(self.control, execute=lambda: {'revision': revision, 'clients_count': 2, 'restarted': True})
        self.alive = False
        status = self.control.nas_status()
        self.assertEqual(status['applied_revision'], revision)
        self.assertEqual(status['job']['status'], 'succeeded')
        self.assertTrue(status['can_sync'])
        self.assertNotIn('clients_count', json.dumps(status))
        self.assertEqual(self.control.nas_submit(payload)['job']['id'], identifier)
        self.assertEqual(self.starts, 1)
        with self.assertRaises(broker.PublicError) as conflict:
            self.control.submit('check', payload)
        self.assertEqual(conflict.exception.code, 'request_conflict')

    def test_nas_failure_preserves_previous_applied_revision_and_sanitizes_private_result(self):
        journal = self.control.nas_journal()
        journal.update(applied_revision='b' * 64, last_applied_at=broker.now())
        self.control.nas_save(journal)
        self.control.nas_submit({'request_id': str(uuid.uuid4())})
        broker.nas_worker(self.control, execute=lambda: {'revision': 'c' * 64, 'clients_count': 2, 'restarted': True, 'secret': 'private-diagnostic'})
        self.alive = False
        status = self.control.nas_status()
        self.assertEqual(status['applied_revision'], 'b' * 64)
        self.assertEqual(status['job']['status'], 'failed')
        self.assertEqual(status['job']['error'], 'sync_failed')
        self.assertNotIn('private-diagnostic', json.dumps(status))
        self.control.nas_submit({'request_id': str(uuid.uuid4())})
        broker.nas_worker(self.control, execute=lambda: {'error': 'rollback_failed'})
        self.alive = False
        self.assertEqual(self.control.nas_status()['job']['error'], 'rollback_failed')

    def test_nas_interrupted_queue_and_standalone_cli_lock_fail_closed(self):
        self.cli_lock.mkdir()
        with self.assertRaises(broker.PublicError) as busy:
            self.control.nas_submit({'request_id': str(uuid.uuid4())})
        self.assertEqual(busy.exception.code, 'busy')
        self.cli_lock.rmdir()
        self.control.nas_submit({'request_id': str(uuid.uuid4())})
        self.alive = False
        self.assertEqual(self.control.nas_status()['job']['stage'], 'interrupted')
        self.assertIsNone(self.control.nas_status()['applied_revision'])

    def test_untrusted_state_symlinks_and_group_writable_config_fail_closed(self):
        self.config.chmod(0o660)
        with self.assertRaises(ValueError):
            self.control.status()
        self.config.chmod(0o600)
        (self.state / 'status.json').unlink()
        (self.state / 'status.json').symlink_to(self.package)
        with self.assertRaises(OSError):
            self.control.status()

    def test_bootstrap_defaults_unconfigured_hosts_and_preserves_valid_repository_and_mode(self):
        self.config.unlink()
        with contextlib.redirect_stdout(io.StringIO()):
            broker.bootstrap(self.config, os.getuid())
        self.assertEqual(json.loads(self.config.read_text()), {'schema': 1, 'repository': 'fibernetlb/nexus-radius', 'mode': 'check'})
        custom = {'schema': 1, 'repository': 'trusted-owner/custom-radius', 'mode': 'manual'}
        broker.atomic_json(self.config, custom)
        before = self.config.read_bytes()
        with contextlib.redirect_stdout(io.StringIO()):
            broker.bootstrap(self.config, os.getuid())
        self.assertEqual(self.config.read_bytes(), before)
        broker.atomic_json(self.config, {'schema': 1, 'repository': '', 'mode': 'manual'})
        with contextlib.redirect_stdout(io.StringIO()):
            broker.bootstrap(self.config, os.getuid())
        self.assertEqual(json.loads(self.config.read_text())['mode'], 'check')
        broker.atomic_json(self.config, {'schema': 1, 'repository': '../untrusted', 'mode': 'manual'})
        before = self.config.read_bytes()
        with self.assertRaises(ValueError):
            broker.bootstrap(self.config, os.getuid())
        self.assertEqual(self.config.read_bytes(), before)

    def test_system_socket_strict_contract_concurrent_replay_and_maintenance_exclusion(self):
        control = broker.Control(self.state, self.config, self.package, self.cli_lock, os.getuid(),
                                 self.launch, lambda: self.alive,
                                 system_probe=lambda: {'radius_state': 'active', 'observed_at': broker.now()})
        identifier = str(uuid.uuid4())
        payload = {'request_id': identifier, 'action': 'reboot', 'confirm': True}
        with self.serving(control) as path:
            status, value = self.request(path, endpoint='/system/status')
            self.assertEqual(status, 200)
            self.assertTrue(value['data']['can_run'])
            for invalid in [{**payload, 'confirm': False}, {**payload, 'unit': 'nginx'}, {**payload, 'action': 'shell'}, {**payload, 'argv': ['id']}]:
                self.assertEqual(self.request(path, 'POST', '/system/run', invalid)[0], 400)
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                replies = list(pool.map(lambda _: self.request(path, 'POST', '/system/run', payload), range(4)))
            self.assertTrue(all(status == 202 for status, _ in replies))
            self.assertTrue(all(value['data']['job']['id'] == identifier for _, value in replies))
            self.assertEqual(self.starts, 1)
            self.assertEqual(self.request(path, 'POST', '/system/run', {**payload, 'action': 'shutdown'})[0], 409)
            self.assertEqual(self.request(path, 'POST', '/nas/sync', {'request_id': str(uuid.uuid4())})[0], 409)
            self.assertEqual(self.request(path, 'POST', '/check', {'request_id': str(uuid.uuid4())})[0], 409)
        self.alive = False
        control.recover()
        self.assertEqual(control.system_status()['job']['stage'], 'interrupted')
        self.assertEqual(self.starts, 1, 'Interrupted power requests are never automatically executed')

    def test_system_worker_only_accepts_verified_restart_or_requested_power(self):
        control = broker.Control(self.state, self.config, self.package, self.cli_lock, os.getuid(),
                                 self.launch, lambda: self.alive,
                                 system_probe=lambda: {'radius_state': 'active', 'observed_at': broker.now()})
        def result(identifier, action):
            return {'id': identifier, 'action': action, 'outcome': 'complete' if action == 'restart-radius' else 'requested',
                    'radius_state': 'active' if action == 'restart-radius' else 'unknown',
                    'service_verified': action == 'restart-radius', 'power_observed': False, 'error': None,
                    'started_at': broker.now(), 'finished_at': broker.now()}
        for action in ['restart-radius', 'reboot', 'shutdown']:
            self.alive = False
            control.system_submit({'request_id': str(uuid.uuid4()), 'action': action, 'confirm': True})
            broker.system_worker(control, execute=result)
            self.alive = False
            value = control.system_status()
            self.assertEqual(value['job']['status'], 'complete' if action == 'restart-radius' else 'requested')
            self.assertIs(value['job']['power_observed'], False)
        control.system_submit({'request_id': str(uuid.uuid4()), 'action': 'reboot', 'confirm': True})
        broker.system_worker(control, execute=lambda identifier, action: {**result(identifier, action), 'outcome': 'complete', 'service_verified': True, 'secret': 'PRIVATE'})
        self.alive = False
        self.assertEqual(control.system_status()['job']['status'], 'failed')
        self.assertNotIn('PRIVATE', json.dumps(control.system_status()))

    def test_fixed_system_helper_mock_suite_is_part_of_linux_broker_verification(self):
        # This suite replaces every systemctl call with a fake executor.
        result = subprocess.run([sys.executable, '-B', str(Path(__file__).with_name('system-control.test.py'))],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, (result.stderr or result.stdout)[-8000:])

    def test_native_radius_reader_mock_suite_is_part_of_linux_broker_verification(self):
        result = subprocess.run([sys.executable, '-B', str(Path(__file__).with_name('radius-logs.test.py'))],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, (result.stderr or result.stdout)[-8000:])

    def test_radius_log_endpoint_has_no_mutations_queries_or_request_payloads(self):
        value = {'supported': True, 'observed_at': broker.now(), 'events': [], 'coverage': {}}
        with patch.object(self.control, 'radius_logs', return_value=value) as read:
            with self.serving() as path:
                status, response = self.request(path, endpoint='/radius/logs')
                self.assertEqual(status, 200)
                self.assertEqual(response, {'data': value})
                self.assertEqual(self.request(path, endpoint='/radius/logs?path=/root/private')[0], 404)
                self.assertEqual(self.request(path, method='POST', endpoint='/radius/logs', payload={'path': '/root/private'})[0], 404)
                self.assertEqual(self.request(path, endpoint='/radius/logs', payload={'command': 'PRIVATE'})[0], 400)
            self.assertEqual(read.call_count, 1)
        self.assertEqual(self.starts, 0)

    def test_radius_reader_uses_only_fixed_trusted_helper_and_short_lived_cache(self):
        value = {'supported': True, 'observed_at': broker.now(), 'events': [], 'coverage': {}}
        result = type('Result', (), {'returncode': 0, 'stdout': json.dumps(value).encode()})()
        with patch.object(broker, 'trusted_helper') as trust, patch.object(broker.subprocess, 'run', return_value=result) as execute:
            self.assertEqual(self.control.radius_logs(), value)
            self.assertEqual(self.control.radius_logs(), value)
            self.assertEqual(execute.call_count, 1)
            trust.assert_called_once_with(broker.RADIUS_LOG_HELPER, self.control.owner)
            args, kwargs = execute.call_args
            self.assertEqual(args[0], ['/usr/bin/python3', '-B', '/usr/local/lib/accel-radius-updater/radius-logs.py'])
            self.assertEqual(kwargs['timeout'], 2)
            self.assertFalse(kwargs['shell'])
            self.assertEqual(kwargs['stderr'], subprocess.DEVNULL)
        self.control.radius_log_cache = None
        with patch.object(broker, 'trusted_helper', side_effect=ValueError('PRIVATE')), patch.object(broker.subprocess, 'run') as execute:
            with self.assertRaises(ValueError):
                self.control.radius_logs()
            execute.assert_not_called()

    def test_actual_worker_survives_broker_restart_pins_tag_and_exposes_no_diagnostic(self):
        fake = self.root / 'fake-cli'
        trace = self.root / 'arguments.json'
        finish = self.root / 'finish-worker'
        fake.write_text("#!/usr/bin/python3\nimport json,os,sys,time\nfrom pathlib import Path\n" +
                        f"Path({str(trace)!r}).write_text(json.dumps(sys.argv[1:]))\n" +
                        f"Path({str(self.state / 'dashboard-progress.json')!r}).write_text(json.dumps({{'id':os.environ['NEXUS_UPDATE_JOB_ID'],'stage':'testing'}}))\n" +
                        "print('synthetic-private-diagnostic',file=sys.stderr,flush=True)\n" +
                        f"deadline=time.monotonic()+10\nwhile not Path({str(finish)!r}).exists() and time.monotonic()<deadline: time.sleep(0.02)\n" +
                        "sys.exit(1)\n")
        fake.chmod(0o755)
        module = str(Path(__file__).with_name('update-broker.py'))
        code = f"import importlib.util,sys;sys.dont_write_bytecode=True;s=importlib.util.spec_from_file_location('b',{module!r});b=importlib.util.module_from_spec(s);s.loader.exec_module(b);b.CLI={str(fake)!r};b.worker(b.Control({str(self.state)!r},{str(self.config)!r},{str(self.package)!r},{str(self.cli_lock)!r},{os.getuid()}))"

        def launch():
            self.starts += 1
            self.processes.append(subprocess.Popen([sys.executable, '-B', '-c', code], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))

        active = lambda: bool(self.processes) and self.processes[-1].poll() is None
        control = self.new_control(launch, active)
        payload = {'request_id': str(uuid.uuid4()), 'version': 'v1.0.2'}
        with self.serving(control) as path:
            self.assertEqual(self.request(path, 'POST', '/apply', payload)[0], 202)
            deadline = time.monotonic() + 4
            while not trace.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(trace.exists())
            self.assertEqual(json.loads(trace.read_text()), ['apply', '--tag', 'v1.0.2'])
        self.assertTrue(active(), 'Stopping the broker does not stop its independent update worker')
        restarted = self.new_control(launch, active)
        with self.serving(restarted) as path:
            self.assertEqual(self.request(path, 'POST', '/apply', payload)[0], 202)
            self.assertEqual(self.starts, 1)
            finish.write_text('finish the fixture task')
            self.processes[-1].wait(timeout=5)
            status, response = self.request(path)
            self.assertEqual(status, 200)
            self.assertEqual(response['data']['job']['status'], 'failed')
            self.assertNotIn('synthetic-private-diagnostic', json.dumps(response))
        self.assertIn('synthetic-private-diagnostic', (self.state / 'dashboard-worker.log').read_text())
        self.assertEqual((self.state / 'dashboard-worker.log').stat().st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
