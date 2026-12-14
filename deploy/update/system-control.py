#!/usr/bin/env python3
"""Fixed local service/power actions. No caller-supplied units, paths or argv."""
import contextlib
import datetime
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import uuid

STATE = Path('/var/lib/accel-radius-updates')
LOCK = Path('/run/lock/accel-radius-update.lock')
SYSTEMCTL = '/usr/bin/systemctl'
RADIUS_UNIT = 'nexus-freeradius.service'
ACTIONS = ('restart-radius', 'reboot', 'shutdown')
STATES = ('active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading', 'unknown')
ENVIRONMENT = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'}
ERRORS = ('command_failed', 'interrupted', 'busy', 'history_full', 'unavailable')


class ControlError(Exception):
    pass


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')


def validate(identifier, action):
    if not isinstance(identifier, str) or not re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}', identifier) or str(uuid.UUID(identifier)) != identifier or action not in ACTIONS:
        raise ControlError('invalid_request')


def trusted_directory(path, owner=0):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o077 or path.resolve(strict=True) != path:
        raise ControlError('unavailable')


def read_journal(path, owner=0):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {'schema': 1, 'jobs': []}
    with os.fdopen(descriptor, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_mode & 0o077 or info.st_nlink != 1 or info.st_size > 65536:
            raise ControlError('unavailable')
        value = json.loads(stream.read(65537))
    return validate_journal(value)


def validate_journal(value):
    if not isinstance(value, dict) or set(value) != {'schema', 'jobs'} or value['schema'] != 1 or not isinstance(value['jobs'], list) or len(value['jobs']) > 64:
        raise ControlError('unavailable')
    seen = set()
    for job in value['jobs']:
        if not isinstance(job, dict) or set(job) != {'id', 'action', 'outcome', 'radius_state', 'service_verified', 'power_observed', 'error', 'started_at', 'finished_at'}:
            raise ControlError('unavailable')
        validate(job['id'], job['action'])
        if job['id'] in seen or job['outcome'] not in ('executing', 'complete', 'requested', 'failed') or job['radius_state'] not in STATES or type(job['service_verified']) is not bool or job['power_observed'] is not False or job['error'] not in (None,) + ERRORS:
            raise ControlError('unavailable')
        if job['outcome'] == 'complete' and (job['action'] != 'restart-radius' or job['radius_state'] != 'active' or not job['service_verified']):
            raise ControlError('unavailable')
        if job['outcome'] == 'requested' and (job['action'] == 'restart-radius' or job['service_verified']):
            raise ControlError('unavailable')
        if job['service_verified'] and job['outcome'] != 'complete' or job['outcome'] != 'failed' and job['error'] is not None:
            raise ControlError('unavailable')
        if any(timestamp is not None and (not isinstance(timestamp, str) or len(timestamp) > 40) for timestamp in (job['started_at'], job['finished_at'])):
            raise ControlError('unavailable')
        seen.add(job['id'])
    return value


def write_journal(path, value):
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex)
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
            json.dump(validate_journal(value), stream, separators=(',', ':'))
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    finally:
        temporary.unlink(missing_ok=True)


@contextlib.contextmanager
def exclusive(lock=LOCK, owner=0):
    # Identical mkdir lock to standalone updater and NAS helper, never a shell.
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise ControlError('busy') from None
    info = lock.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o077:
        raise ControlError('unavailable')
    lease = {'retain': False}
    try:
        yield lease
    finally:
        current = lock.lstat()
        if (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino):
            raise ControlError('unavailable')
        if not lease['retain']:
            lock.rmdir()


def invoke(arguments, timeout, execute=None, capture=False):
    try:
        return (execute or subprocess.run)(arguments, timeout=timeout, check=False, shell=False, close_fds=True,
                                           env=dict(ENVIRONMENT), stdin=subprocess.DEVNULL,
                                           stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                                           stderr=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        raise ControlError('interrupted') from None
    except (OSError, subprocess.SubprocessError):
        raise ControlError('command_failed') from None


def service_status(execute=None):
    state = 'unknown'
    try:
        result = invoke([SYSTEMCTL, 'show', '--property=ActiveState', RADIUS_UNIT], 3, execute, capture=True)
        if result.returncode == 0 and isinstance(result.stdout, bytes) and len(result.stdout) <= 2048:
            values = dict(line.split('=', 1) for line in result.stdout.decode('ascii').splitlines() if '=' in line)
            state = values.get('ActiveState') if values.get('ActiveState') in STATES else 'unknown'
    except (ControlError, UnicodeError, ValueError):
        pass
    return {'radius_state': state, 'observed_at': now() if state != 'unknown' else None}


def fixed_action(action, execute=None):
    if action not in ACTIONS:
        raise ControlError('invalid_request')
    if action == 'restart-radius':
        if invoke([SYSTEMCTL, 'restart', RADIUS_UNIT], 30, execute).returncode != 0:
            raise ControlError('command_failed')
        if invoke([SYSTEMCTL, 'is-active', '--quiet', RADIUS_UNIT], 5, execute).returncode != 0:
            raise ControlError('command_failed')
        return {'outcome': 'complete', 'radius_state': 'active', 'service_verified': True, 'power_observed': False, 'error': None}
    operation = 'reboot' if action == 'reboot' else 'poweroff'
    if invoke([SYSTEMCTL, '--no-block', operation], 5, execute).returncode != 0:
        raise ControlError('command_failed')
    return {'outcome': 'requested', 'radius_state': 'unknown', 'service_verified': False, 'power_observed': False, 'error': None}


def run_action(identifier, action, state=STATE, lock=LOCK, owner=0, execute=None):
    validate(identifier, action)
    trusted_directory(state, owner)
    path = state / 'system-executions.json'
    # A successful power request retains /run's shared lock until the next boot.
    # Terminal replay must therefore be readable without acquiring that lock.
    for previous in read_journal(path, owner)['jobs']:
        if previous['id'] == identifier:
            if previous['action'] != action:
                raise ControlError('request_conflict')
            if previous['outcome'] != 'executing':
                return dict(previous)
    with exclusive(lock, owner) as lease:
        journal = read_journal(path, owner)
        for job in journal['jobs']:
            if job['id'] == identifier:
                if job['action'] != action:
                    raise ControlError('request_conflict')
                if job['outcome'] == 'executing':
                    job.update(outcome='failed', error='interrupted', finished_at=now())
                    write_journal(path, journal)
                return dict(job)  # Never execute an uncertain or completed UUID twice.
        if len(journal['jobs']) >= 64:
            raise ControlError('history_full')
        job = {'id': identifier, 'action': action, 'outcome': 'executing', 'radius_state': 'unknown',
               'service_verified': False, 'power_observed': False, 'error': None, 'started_at': now(), 'finished_at': None}
        journal['jobs'].append(job)
        write_journal(path, journal)  # Durable intent before contacting PID 1.
        if action in ('reboot', 'shutdown') and lease is not None:
            # PID 1 may accept power before its reply is lost. Retain before
            # dispatch, including timeout/nonzero/unknown outcomes.
            lease['retain'] = True
        try:
            job.update(fixed_action(action, execute))
        except ControlError as failure:
            uncertain = action in ('reboot', 'shutdown') or str(failure) == 'interrupted'
            if uncertain and lease is not None:
                lease['retain'] = True
            job.update(outcome='failed', error='interrupted' if uncertain else 'command_failed')
        job['finished_at'] = now()
        write_journal(path, journal)
        return dict(job)


def main():
    if sys.platform != 'linux' or os.getuid() != 0:
        raise ControlError('forbidden')
    os.umask(0o077)
    if sys.argv[1:] == ['--status']:
        print(json.dumps(service_status(), separators=(',', ':')))
        return 0
    if len(sys.argv) != 4 or sys.argv[1] != '--run':
        raise ControlError('invalid_request')
    result = run_action(sys.argv[2], sys.argv[3])
    print(json.dumps(result, separators=(',', ':')))
    return 0 if result['outcome'] in ('complete', 'requested') else 1


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        print('{"outcome":"failed","error":"unavailable"}')
        sys.exit(1)
