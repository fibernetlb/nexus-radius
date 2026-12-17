#!/usr/bin/env python3
"""Local update control. Only the fixed worker unit may run privileged updates."""
import contextlib
import datetime
import fcntl
import http.server
import json
import os
from pathlib import Path
import pwd
import re
import socket
import socketserver
import stat
import struct
import subprocess
import sys
import threading
import time
import uuid

STATE = Path('/var/lib/accel-radius-updates')
CONFIG = Path('/etc/accel-radius/update.json')
PACKAGE = Path('/opt/accel-radius/package.json')
CLI_LOCK = Path('/run/lock/accel-radius-update.lock')
SOCKET = Path('/run/accel-radius-updater/control.sock')
WORKER = 'nexus-radius-update-worker.service'
CLI = '/usr/local/sbin/accel-radius-update'
NAS_HELPER = '/usr/local/lib/accel-radius-updater/nas-sync.py'
SYSTEM_HELPER = '/usr/local/lib/accel-radius-updater/system-control.py'
RADIUS_LOG_HELPER = '/usr/local/lib/accel-radius-updater/radius-logs.py'
HOST_HELPER = '/opt/accel-radius/deploy/update/host-security.py'
SYSTEM_ACTIONS = ('restart-radius', 'reboot', 'shutdown')
SYSTEM_STATES = ('active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading', 'unknown')
SYSTEM_PHASES = {
    'queued': 'Waiting for the confirmed system action.',
    'executing': 'Executing the confirmed system action.',
    'complete': 'RADIUS service restart verified active.',
    'requested': 'Power request accepted; completion cannot be observed here.',
    'failed': 'The system action could not be confirmed.',
    'interrupted': 'The system action was interrupted; outcome is unknown. It will not be repeated automatically.'
}
NAS_PHASES = {
    'queued': 'Waiting to apply NAS settings.',
    'applying': 'Validating and applying RADIUS clients.',
    'complete': 'NAS settings applied to RADIUS.',
    'failed': 'NAS settings could not be applied. Retry after checking the RADIUS service.',
    'interrupted': 'NAS apply was interrupted. Retry to apply the saved settings.'
}
PHASES = {
    'queued': 'Waiting to start.', 'checking': 'Checking for a stable release.',
    'downloading': 'Downloading the verified release.', 'verifying': 'Verifying release integrity.',
    'testing': 'Testing the release in isolation.', 'maintenance': 'Starting the maintenance interruption.',
    'backup': 'Backing up the current installation.', 'probation': 'Validating the candidate with private copies.',
    'installing': 'Installing the release.', 'restarting': 'Restarting application services.',
    'health': 'Checking the updated services.', 'tools': 'Refreshing update tools.',
    'complete': 'Update task completed.', 'failed': 'Update task failed. Review the server update log.',
    'interrupted': 'Update task was interrupted. Server review is required.'
}
ACTIVE = {'queued', 'running'}


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')


def version(value):
    if not isinstance(value, str) or len(value) > 64 or not re.fullmatch(r'v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)', value):
        raise ValueError('Invalid stable version')
    result = tuple(int(part) for part in value.removeprefix('v').split('.'))
    if any(part > 9007199254740991 for part in result):
        raise ValueError('Invalid stable version')
    return result


def repository(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}', value) or value.split('/')[1] in ('.', '..'):
        raise ValueError('Invalid repository')
    return value


def request_id(value):
    if not isinstance(value, str) or str(uuid.UUID(value)) != value:
        raise ValueError('Invalid request identifier')
    return value


def trusted_json(path, owner=0, fallback=None, maximum=65536):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return fallback
    with os.fdopen(descriptor, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022 or info.st_size > maximum:
            raise ValueError('Untrusted local update state')
        data = stream.read(maximum + 1)
        if len(data) > maximum:
            raise ValueError('Oversized local update state')
        return json.loads(data)


def atomic_json(path, value):
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex)
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
            json.dump(value, stream, separators=(',', ':'))
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)


def trusted_helper(path, owner=0):
    path = Path(path)
    parent = path.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != owner or parent.st_mode & 0o022 or path.parent.resolve(strict=True) != path.parent:
        raise ValueError('Untrusted system helper')
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022 or info.st_nlink != 1 or not 0 < info.st_size <= 2 * 1024 * 1024:
            raise ValueError('Untrusted system helper')
    finally:
        os.close(descriptor)


class PublicError(Exception):
    def __init__(self, code, message, status=400):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


class Control:
    def __init__(self, state=STATE, config=CONFIG, package=PACKAGE, cli_lock=CLI_LOCK, owner=0, launch=None, active=None, system_probe=None):
        self.state, self.config, self.package, self.cli_lock, self.owner = Path(state), Path(config), Path(package), Path(cli_lock), owner
        self.launch = launch or self.launch_worker
        self.active = active or self.worker_active
        self.system_probe = system_probe or self.probe_system
        self.system_probe_override = system_probe is not None
        self.radius_log_lock = threading.Lock()
        self.radius_log_cache = None
        self.radius_log_observed = 0

    def host_security(self, payload):
        # Keep the control broker unprivileged. Only a fixed, isolated host
        # worker receives network administration capability. No user-supplied
        # argument, systemd property, unit name or executable is accepted.
        if not isinstance(payload, dict) or payload.get('action') not in ('status', 'stage', 'confirm', 'cancel', 'disable', 'updates'):
            raise PublicError('invalid_request', 'Invalid host security action.')
        data = json.dumps(payload, ensure_ascii=True).encode()
        if len(data) > 32768:
            raise PublicError('invalid_request', 'Invalid host security request.')
        with self.lock():
            if os.path.lexists(self.cli_lock) or self.active():
                raise PublicError('busy', 'Another maintenance action is running.', 409)
            trusted_helper(HOST_HELPER, self.owner)
            command = ['/usr/bin/systemd-run', '--quiet', '--pipe', '--wait', '--collect',
                       '--unit=nexus-radius-host-request.service', '-p', 'Type=exec',
                       '-p', 'RuntimeMaxSec=20s', '-p', 'TimeoutStopSec=2s', '-p', 'UMask=0077',
                       '-p', 'NoNewPrivileges=yes', '-p', 'PrivateTmp=yes', '-p', 'ProtectHome=yes',
                       '-p', 'ProtectSystem=strict', '-p', 'CapabilityBoundingSet=CAP_NET_ADMIN',
                       '-p', 'RestrictAddressFamilies=AF_NETLINK AF_UNIX']
            if payload['action'] == 'updates':
                command.extend(['-p', 'ReadWritePaths=/etc/apt/apt.conf.d'])
            elif payload['action'] != 'status':
                command.extend(['-p', 'ReadWritePaths=/var/lib/accel-radius-updates /etc/systemd/system'])
            command.extend(['/usr/bin/python3', '-I', '-B', HOST_HELPER])
            reply = subprocess.run(command, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'},
                                   timeout=23, check=True, shell=False, close_fds=True)
            if len(reply.stdout) > 16384:
                raise ValueError('Invalid worker response')
            result = json.loads(reply.stdout)
            if not isinstance(result, dict):
                raise ValueError('Invalid worker response')
            return result

    def radius_logs(self):
        # The caller supplies no source, command, path or search expression.
        # Cache bounds fixed journal-reader work even for repeated dashboard polls.
        with self.radius_log_lock:
            if self.radius_log_cache is not None and time.monotonic() - self.radius_log_observed < 10:
                return self.radius_log_cache
            trusted_helper(RADIUS_LOG_HELPER, self.owner)
            result = subprocess.run(['/usr/bin/python3', '-B', RADIUS_LOG_HELPER],
                                    env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'},
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    timeout=2, check=False, shell=False, close_fds=True)
            if result.returncode != 0 or len(result.stdout) > 65536:
                raise ValueError('RADIUS log observation unavailable')
            value = json.loads(result.stdout)
            if not isinstance(value, dict) or set(value) != {'supported', 'observed_at', 'events', 'coverage'} or value['supported'] is not True or not isinstance(value['events'], list) or len(value['events']) > 100:
                raise ValueError('Invalid RADIUS log observation')
            self.radius_log_cache = value
            self.radius_log_observed = time.monotonic()
            return value

    def system_supported(self):
        if self.system_probe_override:
            return True
        try:
            trusted_helper(SYSTEM_HELPER, self.owner)
            return True
        except (OSError, ValueError):
            return False

    def probe_system(self):
        trusted_helper(SYSTEM_HELPER, self.owner)
        result = subprocess.run(['/usr/bin/python3', '-B', SYSTEM_HELPER, '--status'],
                                env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'},
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=5, check=False, shell=False, close_fds=True)
        if result.returncode != 0 or len(result.stdout) > 4096:
            raise ValueError('System observation unavailable')
        value = json.loads(result.stdout)
        if not isinstance(value, dict) or set(value) != {'radius_state', 'observed_at'} or value['radius_state'] not in SYSTEM_STATES or value['observed_at'] is not None and (not isinstance(value['observed_at'], str) or len(value['observed_at']) > 40):
            raise ValueError('Invalid system observation')
        return value

    @staticmethod
    def launch_worker():
        subprocess.run(['/usr/bin/systemctl', 'start', '--no-block', WORKER], check=True, timeout=3, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    @staticmethod
    def worker_active():
        try:
            result = subprocess.run(['/usr/bin/systemctl', 'show', '--property=ActiveState', '--property=Job', WORKER], check=True, timeout=2, capture_output=True, text=True)
            values = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
            return values.get('ActiveState') in ('active', 'activating', 'reloading') or values.get('Job', '').split(' ', 1)[0] not in ('', '0')
        except (OSError, subprocess.SubprocessError):
            return True  # An uncertain service state must never unlock a job.

    @contextlib.contextmanager
    def lock(self):
        info = self.state.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != self.owner or info.st_mode & 0o077:
            raise ValueError('Untrusted update state directory')
        descriptor = os.open(self.state / 'dashboard-control.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(descriptor)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != self.owner or info.st_mode & 0o077:
                raise ValueError('Untrusted control lock')
            fcntl.flock(descriptor, fcntl.LOCK_EX)
            yield
        finally:
            os.close(descriptor)

    def journal(self):
        data = trusted_json(self.state / 'dashboard-jobs.json', self.owner, {'schema': 1, 'jobs': []})
        if not isinstance(data, dict) or data.get('schema') != 1 or not isinstance(data.get('jobs'), list) or len(data['jobs']) > 64:
            raise ValueError('Invalid update journal')
        for job in data['jobs']:
            request_id(job['id'])
            if job['action'] not in ('check', 'apply') or job['status'] not in ACTIVE | {'succeeded', 'failed'} or job['stage'] not in PHASES:
                raise ValueError('Invalid persisted update job')
            if job['action'] == 'apply':
                version(job['version'])
        return data

    def save(self, journal):
        atomic_json(self.state / 'dashboard-jobs.json', journal)

    def nas_journal(self):
        value = trusted_json(self.state / 'nas-jobs.json', self.owner,
                             {'schema': 1, 'jobs': [], 'applied_revision': None, 'last_applied_at': None})
        if not isinstance(value, dict) or value.get('schema') != 1 or not isinstance(value.get('jobs'), list) or len(value['jobs']) > 64:
            raise ValueError('Invalid NAS journal')
        revision = value.get('applied_revision')
        applied_at = value.get('last_applied_at')
        if (revision is not None and (not isinstance(revision, str) or not re.fullmatch(r'[0-9a-f]{64}', revision))) or (applied_at is not None and (not isinstance(applied_at, str) or len(applied_at) > 40)):
            raise ValueError('Invalid NAS state')
        for job in value['jobs']:
            request_id(job['id'])
            if job.get('status') not in ACTIVE | {'succeeded', 'failed'} or job.get('stage') not in NAS_PHASES or job.get('error') not in (None, 'sync_failed', 'rollback_failed'):
                raise ValueError('Invalid NAS job')
        return value

    def nas_save(self, journal):
        atomic_json(self.state / 'nas-jobs.json', journal)

    def system_journal(self):
        value = trusted_json(self.state / 'system-jobs.json', self.owner, {'schema': 1, 'jobs': []})
        if not isinstance(value, dict) or value.get('schema') != 1 or not isinstance(value.get('jobs'), list) or len(value['jobs']) > 64:
            raise ValueError('Invalid system journal')
        seen = set()
        for job in value['jobs']:
            request_id(job['id'])
            if job['id'] in seen or job.get('action') not in SYSTEM_ACTIONS or job.get('status') not in ACTIVE | {'complete', 'requested', 'failed'} or job.get('stage') not in SYSTEM_PHASES or job.get('error') not in (None, 'command_failed', 'interrupted', 'busy', 'history_full', 'unavailable') or type(job.get('service_verified')) is not bool or job.get('power_observed') is not False:
                raise ValueError('Invalid system job')
            if job['status'] == 'complete' and (job['action'] != 'restart-radius' or not job['service_verified']) or job['status'] == 'requested' and (job['action'] == 'restart-radius' or job['service_verified']):
                raise ValueError('Invalid system completion claim')
            if job['service_verified'] and (job['action'] != 'restart-radius' or job['status'] != 'complete'):
                raise ValueError('Invalid service verification')
            pairs = {'queued': ('queued',), 'running': ('executing',), 'complete': ('complete',), 'requested': ('requested',), 'failed': ('failed', 'interrupted')}
            if job['stage'] not in pairs[job['status']] or job['status'] != 'failed' and job['error'] is not None:
                raise ValueError('Invalid system stage')
            seen.add(job['id'])
        return value

    def system_save(self, journal):
        atomic_json(self.state / 'system-jobs.json', journal)

    def system_reconcile(self, journal):
        job = journal['jobs'][-1] if journal['jobs'] else None
        if job and job['status'] in ACTIVE and not self.active():
            # Never launch a delayed reboot/shutdown after a daemon or host restart.
            job.update(status='failed', stage='interrupted', error='interrupted', finished_at=now())
            self.system_save(journal)
        return journal

    def system_snapshot(self, journal, selected=None, observe=True):
        supported = self.system_supported()
        observation = {'radius_state': 'unknown', 'observed_at': None}
        if supported and observe:
            try:
                candidate = self.system_probe()
                if isinstance(candidate, dict) and set(candidate) == {'radius_state', 'observed_at'} and candidate['radius_state'] in SYSTEM_STATES and (candidate['observed_at'] is None or isinstance(candidate['observed_at'], str) and len(candidate['observed_at']) <= 40):
                    observation = candidate
            except (OSError, ValueError, TypeError, subprocess.SubprocessError):
                pass
        job = selected if selected is not None else (journal['jobs'][-1] if journal['jobs'] else None)
        public = None
        if job:
            public = {key: job.get(key) for key in ('id', 'action', 'status', 'stage', 'started_at', 'finished_at', 'error', 'service_verified')}
            public.update(message=SYSTEM_PHASES[job['stage']], power_observed=False)
        busy = any(row['status'] in ACTIVE for row in journal['jobs'] + self.journal()['jobs'] + self.nas_journal()['jobs']) or os.path.lexists(self.cli_lock) or self.active()
        return {'supported': supported, 'busy': busy, 'can_run': supported and not busy and len(journal['jobs']) < 64,
                **observation, 'job': public, 'error': None if supported else 'unavailable'}

    def system_status(self):
        with self.lock():
            value = self.system_snapshot(self.system_reconcile(self.system_journal()), observe=False)
        # Observation never holds the queue lock while waiting on PID 1.
        if value['supported']:
            try:
                observation = self.system_probe()
                if isinstance(observation, dict) and set(observation) == {'radius_state', 'observed_at'} and observation['radius_state'] in SYSTEM_STATES and (observation['observed_at'] is None or isinstance(observation['observed_at'], str) and len(observation['observed_at']) <= 40):
                    value.update(observation)
            except (OSError, ValueError, TypeError, subprocess.SubprocessError):
                pass
        return value

    def system_submit(self, payload):
        try:
            if not isinstance(payload, dict) or set(payload) != {'request_id', 'action', 'confirm'} or payload['confirm'] is not True or payload['action'] not in SYSTEM_ACTIONS:
                raise ValueError('Invalid fields')
            identifier = request_id(payload['request_id'])
            if not re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}', identifier):
                raise ValueError('Invalid UUID')
        except (ValueError, KeyError, TypeError, AttributeError):
            raise PublicError('invalid_request', 'Confirm one supported system action.') from None
        with self.lock():
            journal = self.system_reconcile(self.system_journal())
            for job in journal['jobs']:
                if job['id'] == identifier:
                    if job['action'] != payload['action']:
                        raise PublicError('request_conflict', 'This request identifier was already used.', 409)
                    return self.system_snapshot(journal, job, observe=False)
            updates, nas = self.reconcile(self.journal()), self.nas_reconcile(self.nas_journal())
            if any(row['id'] == identifier for row in updates['jobs'] + nas['jobs']):
                raise PublicError('request_conflict', 'This request identifier was already used.', 409)
            if any(row['status'] in ACTIVE for row in journal['jobs'] + updates['jobs'] + nas['jobs']) or os.path.lexists(self.cli_lock) or self.active():
                raise PublicError('busy', 'Another maintenance task is running.', 409)
            if not self.system_supported():
                raise PublicError('unavailable', 'The fixed system worker is unavailable.', 503)
            if len(journal['jobs']) >= 64:
                raise PublicError('history_full', 'Protected system history requires operator review.', 503)
            job = {'id': identifier, 'action': payload['action'], 'status': 'queued', 'stage': 'queued', 'error': None,
                   'service_verified': False, 'power_observed': False, 'started_at': now(), 'finished_at': None}
            journal['jobs'].append(job)
            self.system_save(journal)
            try:
                self.launch()
            except (OSError, subprocess.SubprocessError):
                job.update(status='failed', stage='failed', error='unavailable', finished_at=now())
                self.system_save(journal)
                raise PublicError('unavailable', 'The fixed system worker is unavailable.', 503) from None
            return self.system_snapshot(journal, observe=False)

    def nas_reconcile(self, journal, recover_queued=False):
        job = journal['jobs'][-1] if journal['jobs'] else None
        if job and job['status'] in ACTIVE and not self.active() and not (job['status'] == 'queued' and recover_queued):
            job.update(status='failed', stage='interrupted', error='sync_failed', finished_at=now())
            self.nas_save(journal)
        return journal

    def nas_snapshot(self, journal, selected=None):
        selected = selected if selected is not None else (journal['jobs'][-1] if journal['jobs'] else None)
        job = None
        if selected:
            job = {key: selected.get(key) for key in ('id', 'status', 'stage', 'started_at', 'finished_at')}
            job.update(message=NAS_PHASES[selected['stage']], error=selected.get('error'))
        busy = any(row['status'] in ACTIVE for row in journal['jobs'] + self.journal()['jobs'] + self.system_journal()['jobs']) or os.path.lexists(self.cli_lock) or self.active()
        return {'supported': True, 'busy': busy, 'can_sync': not busy,
                'applied_revision': journal.get('applied_revision'), 'last_applied_at': journal.get('last_applied_at'), 'job': job}

    def nas_status(self):
        with self.lock():
            return self.nas_snapshot(self.nas_reconcile(self.nas_journal()))

    def nas_submit(self, payload):
        try:
            if not isinstance(payload, dict) or set(payload) != {'request_id'}:
                raise ValueError('Invalid fields')
            identifier = request_id(payload['request_id'])
        except (ValueError, KeyError, TypeError, AttributeError):
            raise PublicError('invalid_request', 'Invalid NAS apply request.') from None
        with self.lock():
            journal = self.nas_reconcile(self.nas_journal())
            for job in journal['jobs']:
                if job['id'] == identifier:
                    return self.nas_snapshot(journal, job)
            updates = self.reconcile(self.journal())
            systems = self.system_reconcile(self.system_journal())
            if any(job['status'] in ACTIVE for job in journal['jobs'] + updates['jobs'] + systems['jobs']) or os.path.lexists(self.cli_lock) or self.active():
                raise PublicError('busy', 'Another maintenance task is running.', 409)
            # IDs are global across both queues so a retry cannot mean another operation.
            if any(job['id'] == identifier for job in updates['jobs'] + systems['jobs']):
                raise PublicError('request_conflict', 'This request identifier was already used.', 409)
            job = {'id': identifier, 'status': 'queued', 'stage': 'queued', 'error': None, 'started_at': now(), 'finished_at': None}
            journal['jobs'] = (journal['jobs'] + [job])[-64:]
            self.nas_save(journal)
            try:
                self.launch()
            except (OSError, subprocess.SubprocessError):
                job.update(status='failed', stage='failed', error='sync_failed', finished_at=now())
                self.nas_save(journal)
                raise PublicError('unavailable', 'The local NAS apply worker is unavailable.', 503) from None
            return self.nas_snapshot(journal)

    def configuration(self):
        config = trusted_json(self.config, self.owner)
        if not isinstance(config, dict) or config.get('schema') != 1 or config.get('mode') not in ('manual', 'check'):
            raise ValueError('Invalid updater configuration')
        repository(config.get('repository'))
        return config

    def snapshot(self, journal, selected=None):
        config = self.configuration()
        package = trusted_json(self.package, self.owner, maximum=16384)
        current = package['version']
        version(current)
        cache = trusted_json(self.state / 'status.json', self.owner, {})
        latest, checked = None, None
        if isinstance(cache, dict) and cache.get('repository') == config['repository']:
            try:
                version(cache['release'])
                latest, checked = cache['release'], cache.get('checked_at')
                if checked is not None and (not isinstance(checked, str) or len(checked) > 40):
                    checked = None
            except (ValueError, KeyError, TypeError):
                pass
        available = latest is not None and version(latest) > version(current)
        job = selected if selected is not None else (journal['jobs'][-1] if journal['jobs'] else None)
        public = None
        if job:
            public = {key: job.get(key) for key in ('id', 'action', 'status', 'stage', 'started_at', 'finished_at')}
            public.update(message=PHASES[job['stage']], error=PHASES[job['stage']] if job['status'] == 'failed' else None, restart_expected=job['action'] == 'apply' and job['status'] in ACTIVE and job['stage'] in ('maintenance', 'backup', 'probation', 'installing', 'restarting', 'health', 'tools'))
        busy = any(item['status'] in ACTIVE for item in journal['jobs'] + self.nas_journal()['jobs'] + self.system_journal()['jobs']) or os.path.lexists(self.cli_lock) or self.active()
        return {'supported': True, 'repository': config['repository'], 'mode': config['mode'], 'current_version': current, 'latest_version': latest, 'last_checked': checked, 'available': available, 'can_apply': available and not busy, 'job': public}

    def reconcile(self, journal, recover_queued=False):
        job = journal['jobs'][-1] if journal['jobs'] else None
        if job and job['status'] in ACTIVE and not self.active() and not (job['status'] == 'queued' and recover_queued):
            job.update(status='failed', stage='interrupted', finished_at=now())
            self.save(journal)
        return journal

    def status(self):
        with self.lock():
            return self.snapshot(self.reconcile(self.journal()))

    def submit(self, action, payload):
        try:
            if not isinstance(payload, dict) or set(payload) != ({'request_id', 'version'} if action == 'apply' else {'request_id'}):
                raise ValueError('Invalid fields')
            identifier = request_id(payload['request_id'])
            if action == 'apply':
                version(payload['version'])
        except (ValueError, KeyError, TypeError, AttributeError):
            raise PublicError('invalid_request', 'Invalid update request.') from None
        with self.lock():
            journal = self.reconcile(self.journal())
            for job in journal['jobs']:
                if job['id'] == identifier:
                    if job['action'] != action or job.get('version') != payload.get('version'):
                        raise PublicError('request_conflict', 'This request identifier was already used.', 409)
                    return self.snapshot(journal, job)
            status = self.snapshot(journal)
            nas = self.nas_reconcile(self.nas_journal())
            systems = self.system_reconcile(self.system_journal())
            if any(job['status'] in ACTIVE for job in journal['jobs'] + nas['jobs'] + systems['jobs']) or os.path.lexists(self.cli_lock) or self.active():
                raise PublicError('busy', 'Another update task is running.', 409)
            if any(job['id'] == identifier for job in nas['jobs'] + systems['jobs']):
                raise PublicError('request_conflict', 'This request identifier was already used.', 409)
            if action == 'apply' and (not status['available'] or payload['version'] != status['latest_version']):
                raise PublicError('version_changed', 'Check for updates again before installing.', 409)
            job = {'id': identifier, 'action': action, 'version': payload.get('version'), 'status': 'queued', 'stage': 'queued', 'started_at': now(), 'finished_at': None}
            journal['jobs'] = (journal['jobs'] + [job])[-64:]
            self.save(journal)
            try:
                self.launch()
            except (OSError, subprocess.SubprocessError):
                job.update(status='failed', stage='failed', finished_at=now())
                self.save(journal)
                raise PublicError('unavailable', 'The update worker is unavailable.', 503) from None
            return self.snapshot(journal)

    def recover(self):
        with self.lock():
            journal = self.reconcile(self.journal(), recover_queued=True)
            nas = self.nas_reconcile(self.nas_journal(), recover_queued=True)
            self.system_reconcile(self.system_journal())
            if (journal['jobs'] and journal['jobs'][-1]['status'] == 'queued') or (nas['jobs'] and nas['jobs'][-1]['status'] == 'queued'):
                self.launch()


def worker(control):
    with control.lock():
        systems = control.system_journal()
        system_pending = bool(systems['jobs'] and systems['jobs'][-1]['status'] == 'queued')
    if system_pending:
        return system_worker(control)
    with control.lock():
        nas = control.nas_journal()
        nas_pending = bool(nas['jobs'] and nas['jobs'][-1]['status'] == 'queued')
    if nas_pending:
        return nas_worker(control)
    with control.lock():
        journal = control.journal()
        if not journal['jobs'] or journal['jobs'][-1]['status'] != 'queued':
            return
        job = journal['jobs'][-1]
        if os.path.lexists(control.cli_lock) or any(row['status'] in ACTIVE for row in control.system_journal()['jobs']):
            job.update(status='failed', stage='failed', finished_at=now())
            control.save(journal)
            return
        if job['action'] == 'apply':
            status = control.snapshot(journal)
            if not status['available'] or status['latest_version'] != job['version']:
                job.update(status='failed', stage='failed', finished_at=now())
                control.save(journal)
                return
        job.update(status='running', stage='checking')
        control.save(journal)

        identifier, action, tag = job['id'], job['action'], job.get('version')
    arguments = [CLI, action] + (['--tag', tag] if action == 'apply' else [])
    environment = {'PATH': '/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root', 'NODE_ENV': 'production', 'NEXUS_UPDATE_JOB_ID': identifier}
    result = 1
    try:
        descriptor = os.open(control.state / 'dashboard-worker.log', os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, 'wb') as diagnostic:
            os.fchmod(diagnostic.fileno(), 0o600)
            process = subprocess.Popen(arguments, env=environment, stdout=diagnostic, stderr=subprocess.STDOUT, close_fds=True)
            while process.poll() is None:
                try:
                    progress = trusted_json(control.state / 'dashboard-progress.json', control.owner, {})
                    if progress.get('id') == identifier and progress.get('stage') in PHASES:
                        with control.lock():
                            journal = control.journal()
                            journal['jobs'][-1]['stage'] = progress['stage']
                            control.save(journal)
                except (ValueError, OSError, TypeError):
                    pass
                time.sleep(0.3)
            result = process.returncode
    except (OSError, subprocess.SubprocessError):
        pass
    with control.lock():
        journal = control.journal()
        job = journal['jobs'][-1]
        if job['id'] != identifier:
            raise ValueError('Active update job changed unexpectedly')
        job.update(status='succeeded' if result == 0 else 'failed', stage='complete' if result == 0 else 'failed', finished_at=now())
        control.save(journal)


def nas_worker(control, execute=None):
    with control.lock():
        journal = control.nas_journal()
        if not journal['jobs'] or journal['jobs'][-1]['status'] != 'queued':
            return
        job = journal['jobs'][-1]
        if os.path.lexists(control.cli_lock) or any(row['status'] in ACTIVE for row in control.journal()['jobs'] + control.system_journal()['jobs']):
            job.update(status='failed', stage='failed', error='sync_failed', finished_at=now())
            control.nas_save(journal)
            return
        job.update(status='running', stage='applying')
        control.nas_save(journal)
        identifier = job['id']
    result = None
    try:
        if execute is None:
            completed = subprocess.run(['/usr/bin/python3', '-B', NAS_HELPER], env={'PATH': '/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'},
                                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=90, check=False)
            if len(completed.stdout) <= 4096:
                result = json.loads(completed.stdout)
            if completed.returncode != 0 and not (isinstance(result, dict) and result.get('error') == 'rollback_failed'):
                result = None
        else:
            result = execute()
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    success = isinstance(result, dict) and set(result) == {'revision', 'clients_count', 'restarted'} and isinstance(result.get('revision'), str) and re.fullmatch(r'[a-f0-9]{64}', result['revision']) and type(result.get('clients_count')) is int and 0 <= result['clients_count'] <= 4096 and type(result.get('restarted')) is bool
    with control.lock():
        journal = control.nas_journal()
        job = journal['jobs'][-1]
        if job['id'] != identifier:
            raise ValueError('Active NAS job changed unexpectedly')
        finished = now()
        job.update(status='succeeded' if success else 'failed', stage='complete' if success else 'failed',
                   error=None if success else ('rollback_failed' if isinstance(result, dict) and result.get('error') == 'rollback_failed' else 'sync_failed'), finished_at=finished)
        if success:
            journal.update(applied_revision=result['revision'], last_applied_at=finished)
        control.nas_save(journal)


def system_worker(control, execute=None):
    with control.lock():
        journal = control.system_journal()
        if not journal['jobs'] or journal['jobs'][-1]['status'] != 'queued':
            return
        job = journal['jobs'][-1]
        if os.path.lexists(control.cli_lock) or any(row['status'] in ACTIVE for row in control.journal()['jobs'] + control.nas_journal()['jobs']):
            job.update(status='failed', stage='failed', error='busy', finished_at=now())
            control.system_save(journal)
            return
        job.update(status='running', stage='executing')
        control.system_save(journal)
        identifier, action = job['id'], job['action']
    result = None
    try:
        if execute is None:
            trusted_helper(SYSTEM_HELPER, control.owner)
            completed = subprocess.run(['/usr/bin/python3', '-B', SYSTEM_HELPER, '--run', identifier, action],
                                       env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'},
                                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                       timeout=45, check=False, shell=False, close_fds=True)
            if len(completed.stdout) <= 4096:
                result = json.loads(completed.stdout)
            if completed.returncode != 0 and not (isinstance(result, dict) and result.get('outcome') == 'failed'):
                result = None
        else:
            result = execute(identifier, action)
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        pass
    expected = {'id', 'action', 'outcome', 'radius_state', 'service_verified', 'power_observed', 'error', 'started_at', 'finished_at'}
    valid = isinstance(result, dict) and set(result) == expected and result.get('id') == identifier and result.get('action') == action and result.get('radius_state') in SYSTEM_STATES and type(result.get('service_verified')) is bool and result.get('power_observed') is False
    complete = valid and action == 'restart-radius' and result['outcome'] == 'complete' and result['radius_state'] == 'active' and result['service_verified'] and result['error'] is None
    requested = valid and action in ('reboot', 'shutdown') and result['outcome'] == 'requested' and not result['service_verified'] and result['error'] is None
    with control.lock():
        journal = control.system_journal()
        job = journal['jobs'][-1]
        if job['id'] != identifier:
            raise ValueError('Active system job changed unexpectedly')
        interrupted = valid and result.get('outcome') == 'failed' and result.get('error') == 'interrupted'
        status = 'complete' if complete else 'requested' if requested else 'failed'
        job.update(status=status, stage=status if status != 'failed' else 'interrupted' if interrupted else 'failed',
                   error=None if complete or requested else 'interrupted' if interrupted else 'command_failed',
                   service_verified=bool(complete), power_observed=False, finished_at=now())
        control.system_save(journal)


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_):
        pass

    def respond(self, status, value):
        data = json.dumps(value, separators=(',', ':')).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(data)
        self.close_connection = True

    def dispatch(self):
        try:
            if self.headers.get('Transfer-Encoding') or self.headers.get('Expect'):
                raise PublicError('invalid_request', 'Invalid update request.')
            if self.command == 'GET' and self.path in ('/status', '/nas/status', '/system/status', '/radius/logs'):
                if self.headers.get('Content-Length', '0') != '0':
                    raise PublicError('invalid_request', 'Invalid update request.')
                result = self.server.control.radius_logs() if self.path == '/radius/logs' else self.server.control.system_status() if self.path == '/system/status' else self.server.control.nas_status() if self.path == '/nas/status' else self.server.control.status()
                return self.respond(200, {'data': result})
            if self.command != 'POST' or self.path not in ('/check', '/apply', '/nas/sync', '/system/run', '/security/host'):
                raise PublicError('invalid_request', 'Unknown update operation.', 404)
            try:
                if len(self.headers.get_all('Content-Length', [])) != 1:
                    raise ValueError('Invalid body length')
                length = int(self.headers.get('Content-Length', '-1'))
            except ValueError:
                raise PublicError('invalid_request', 'Invalid update request.') from None
            if length < 2 or length > (32768 if self.path == '/security/host' else 2048) or self.headers.get('Content-Type', '').split(';')[0].strip() != 'application/json':
                raise PublicError('invalid_request', 'Invalid update request.')
            try:
                payload = json.loads(self.rfile.read(length))
            except (ValueError, UnicodeError):
                raise PublicError('invalid_request', 'Invalid update request.') from None
            if self.path == '/security/host':
                return self.respond(200, {'data': self.server.control.host_security(payload)})
            result = self.server.control.system_submit(payload) if self.path == '/system/run' else self.server.control.nas_submit(payload) if self.path == '/nas/sync' else self.server.control.submit(self.path[1:], payload)
            return self.respond(202, {'data': result})
        except PublicError as error:
            self.respond(error.status, {'code': error.code, 'error': error.message})
        except (ValueError, TypeError, KeyError, OSError, subprocess.SubprocessError):
            self.respond(503, {'code': 'unavailable', 'error': 'The local update service is unavailable.'})

    do_GET = dispatch
    do_POST = dispatch


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    request_queue_size = 16

    def __init__(self, path, control, allowed_uid):
        self.control, self.allowed_uid = control, allowed_uid
        self.slots = threading.BoundedSemaphore(8)
        super().__init__(str(path), Handler)

    def process_request(self, request, address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def verify_request(self, request, _):
        request.settimeout(2)
        _, uid, _ = struct.unpack('3i', request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
        if uid in (0, self.allowed_uid):
            return True
        body = b'{"code":"forbidden","error":"Access denied."}'
        request.sendall(b'HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ' + str(len(body)).encode() + b'\r\n\r\n' + body)
        return False


def bootstrap(config_path=CONFIG, owner=0):
    config = trusted_json(config_path, owner)
    if config is not None:
        if not isinstance(config, dict) or config.get('schema') != 1 or config.get('mode') not in ('manual', 'check'):
            raise ValueError('Invalid existing updater configuration; no configuration was replaced')
        if config.get('repository'):
            repository(config['repository'])
            print(config['mode'])
            return
    atomic_json(config_path, {'schema': 1, 'repository': 'fibernetlb/nexus-radius', 'mode': 'check'})
    print('check')


def main():
    if sys.platform != 'linux' or os.getuid() != 0 or len(sys.argv) != 2:
        raise ValueError('Run the installed update broker as root on Linux')
    os.umask(0o077)
    if sys.argv[1] == '--bootstrap':
        return bootstrap()
    control = Control()
    if sys.argv[1] == '--worker':
        return worker(control)
    if sys.argv[1] != '--serve':
        raise ValueError('Unknown broker mode')
    app_uid = pwd.getpwnam('accel-radius').pw_uid
    if app_uid == 0:
        raise ValueError('The application account must be unprivileged')
    parent = SOCKET.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_mode & 0o022:
        raise ValueError('Untrusted update socket directory')
    if os.path.lexists(SOCKET):
        info = SOCKET.lstat()
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid != 0:
            raise ValueError('Untrusted existing update socket')
        SOCKET.unlink()
    with Server(SOCKET, control, app_uid) as server:
        os.chmod(SOCKET, 0o660)
        control.recover()
        server.serve_forever(poll_interval=0.25)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('Local update control failed. Inspect protected server state.', file=sys.stderr)
        sys.exit(1)
