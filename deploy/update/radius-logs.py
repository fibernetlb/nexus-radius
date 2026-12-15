#!/usr/bin/env python3
"""Read only the appliance RADIUS daemon sources; never return message text.

This helper has no arguments, paths or commands supplied by its caller. It does
not change logging, permissions or daemon configuration. Unknown content stays
inside this process, including at error boundaries.
"""
import datetime
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import selectors
import stat
import subprocess
import sys
import time

try:
    import grp
    import pwd
except ImportError:  # Pure classifier tests also run on Windows.
    grp = pwd = None

LOG = Path('/var/log/freeradius/radius.log')
UNIT = 'nexus-freeradius.service'
MAX_BYTES = 256 * 1024
MAX_EVENTS = 100
MAX_LINE = 8192
WINDOW_SECONDS = 24 * 60 * 60
CODES = {
    'daemon_ready': ('info', 'The RADIUS daemon is ready to process requests.'),
    'daemon_stopped': ('info', 'The RADIUS daemon stopped.'),
    'daemon_signal': ('warning', 'The RADIUS daemon received a process signal.'),
    'daemon_unknown_client': ('warning', 'A packet from an unregistered RADIUS client was ignored.'),
    'daemon_bad_message_authenticator': ('warning', 'A packet failed Message-Authenticator validation.'),
    'daemon_bad_authenticator': ('warning', 'A packet failed RADIUS authenticator validation.'),
    'daemon_malformed_packet': ('warning', 'A malformed RADIUS packet was discarded.'),
    'daemon_bind_failed': ('error', 'The RADIUS daemon could not bind a listening socket.'),
    'daemon_configuration_error': ('error', 'The RADIUS daemon reported a configuration or module error.'),
    'daemon_policy_unavailable': ('error', 'The RADIUS daemon could not reach its local policy service.'),
    'daemon_service_failed': ('error', 'The RADIUS daemon process failed.'),
    'daemon_message_hidden': ('info', 'Daemon message content withheld.'),
    'daemon_warning_hidden': ('warning', 'Daemon warning content withheld.'),
    'daemon_error_hidden': ('error', 'Daemon error content withheld.'),
}
SOURCES = ('freeradius_file', 'freeradius_journal')
FILE_PREFIX = re.compile(r'^([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s*:\s*(.*)$')
PACKET_PEER = r'([0-9a-fA-F:.]{3,64})'


def utc(value):
    return value.astimezone(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def classify(message):
    """Classifications select fixed copy. This is not a raw-message redactor."""
    if not isinstance(message, str) or len(message) > MAX_LINE:
        return 'daemon_message_hidden', None
    if re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', message):
        return 'daemon_message_hidden', None
    text, level = message.strip(), 'info'
    text = re.sub(r'^\(\d{1,12}\)\s*', '', text)
    prefix = re.match(r'^(Info|WARNING|Warning|ERROR|Error|Auth|Debug):\s*', text)
    if prefix:
        level = {'error': 'error', 'warning': 'warning'}.get(prefix.group(1).lower(), 'info')
        text = text[prefix.end():]
    if text.startswith(UNIT + ': '):
        text = text[len(UNIT) + 2:]
    code, peer_match = 'daemon_' + {'info': 'message', 'warning': 'warning', 'error': 'error'}[level] + '_hidden', None
    unknown = re.match(r'^Ignoring (?:request|packet)\b.{0,512}\bfrom unknown client\s+' + PACKET_PEER + r'\s+port \d{1,5}\b', text, re.I)
    packet = re.match(r'^Received packet from\s+' + PACKET_PEER + r'\s+(.{0,512})$', text, re.I)
    if unknown:
        code, peer_match = 'daemon_unknown_client', unknown
    elif packet and re.search(r'\binvalid Message-Authenticator\b', packet.group(2), re.I):
        code, peer_match = 'daemon_bad_message_authenticator', packet
    elif packet and re.search(r'\binvalid (?:authenticator|signature)\b', packet.group(2), re.I):
        code, peer_match = 'daemon_bad_authenticator', packet
    elif re.match(r'^(?:Received|Discarding|Dropping|Ignoring) packet\b.{0,256}\b(?:malformed packet|invalid packet length|packet is too short|invalid packet)\b', text, re.I):
        code = 'daemon_malformed_packet'
    elif re.match(r'^Failed binding to (?:auth|acct|authentication|accounting) address\b', text, re.I):
        code = 'daemon_bind_failed'
    elif re.match(r'^rlm_rest(?:\s+\(nexus_rest\))?:.{0,512}\b(?:connection failed|could not connect|failed to connect|connection refused|request failed|timeout)\b', text, re.I):
        code = 'daemon_policy_unavailable'
    elif re.match(r'^(?:Failed to instantiate module|Failed to link to module|Errors reading |Failed parsing |Error parsing )', text, re.I):
        code = 'daemon_configuration_error'
    elif re.fullmatch(r'Ready to process requests\.?', text, re.I):
        code = 'daemon_ready'
    elif re.fullmatch(r'Exiting normally\.?', text, re.I):
        code = 'daemon_stopped'
    elif re.match(r'^Main process exited, code=(?:exited|killed|dumped), status=0/', text, re.I):
        code = 'daemon_stopped'
    elif re.match(r"^(?:Failed with result '[a-z-]+'\.?$|Main process exited, code=(?:exited|killed|dumped), status=|Failed to start Free\s?RADIUS\b)", text, re.I):
        code = 'daemon_service_failed'
    elif re.fullmatch(r'Caught signal \d{1,3}(?:, .{0,256})?\.?', text, re.I):
        code = 'daemon_signal'
    peer = None
    if peer_match:
        try:
            peer = str(ipaddress.ip_address(peer_match.group(1)))
        except ValueError:
            pass
    return code, peer


def event(message, timestamp, source, position):
    code, peer = classify(message)
    severity, fixed_message = CODES[code]
    identity = json.dumps([code, timestamp, source, peer, str(position)], separators=(',', ':')).encode()
    value = {'id': 'native-' + hashlib.sha256(identity).hexdigest(), 'event_at': timestamp,
             'category': 'system', 'type': 'daemon', 'code': code, 'message': fixed_message,
             'severity': severity, 'outcome': 'observed', 'details': {'source': source}}
    if peer:
        value['nas_ip'] = peer
    return value


def identities():
    if grp is None or pwd is None:
        return -1, -1
    try:
        daemon_uid = pwd.getpwnam('freerad').pw_uid
    except KeyError:
        daemon_uid = -1
    try:
        syslog_gid = grp.getgrnam('syslog').gr_gid
    except KeyError:
        syslog_gid = -1
    try:
        application = pwd.getpwnam('accel-radius')
        if daemon_uid == application.pw_uid:
            daemon_uid = -1
        if syslog_gid == application.pw_gid or 'accel-radius' in grp.getgrgid(syslog_gid).gr_mem:
            syslog_gid = -1
    except KeyError:
        pass
    return daemon_uid, syslog_gid


def safe_tail(path=LOG, *, daemon_uid=None, syslog_gid=None):
    """Walk a fixed absolute path with directory fds, rejecting links and devices."""
    if daemon_uid is None or syslog_gid is None:
        daemon_uid, syslog_gid = identities()
    if path != LOG:
        raise ValueError('Unsupported source')
    descriptors = []
    try:
        directory = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        descriptors.append(directory)
        root = os.fstat(directory)
        if not stat.S_ISDIR(root.st_mode) or root.st_uid != 0 or root.st_mode & 0o022:
            raise ValueError('Untrusted source')
        for index, component in enumerate(path.parts[1:-1]):
            directory = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            descriptors.append(directory)
            info = os.fstat(directory)
            special_log_parent = index == 1 and component == 'log' and info.st_uid == 0 and info.st_gid == syslog_gid
            allowed_uid = (0, daemon_uid) if index == 2 else (0,)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid not in allowed_uid or info.st_mode & 0o002 or info.st_mode & 0o020 and not special_log_parent:
                raise ValueError('Untrusted source')
        descriptor = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        descriptors.append(descriptor)
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, daemon_uid) or info.st_mode & 0o022 or info.st_nlink != 1:
            raise ValueError('Untrusted source')
        start = max(0, info.st_size - MAX_BYTES)
        os.lseek(descriptor, start, os.SEEK_SET)
        content = os.read(descriptor, MAX_BYTES)
        if start:
            boundary = content.find(b'\n')
            if boundary < 0:
                return b'', start + len(content), True, (info.st_dev, info.st_ino)
            start += boundary + 1
            content = content[boundary + 1:]
        return content, start, info.st_size > MAX_BYTES, (info.st_dev, info.st_ino)
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


def read_file(since):
    content, position, truncated, identity = safe_tail()
    events, hidden = [], 0
    for line in content.splitlines(keepends=True):
        offset = position
        position += len(line)
        if len(line) > MAX_LINE:
            hidden += 1
            continue
        match = FILE_PREFIX.match(line.decode('utf-8', 'replace').rstrip('\r\n'))
        if not match:
            hidden += 1
            continue
        try:
            timestamp = datetime.datetime.strptime(match.group(1), '%a %b %d %H:%M:%S %Y').astimezone(datetime.timezone.utc)
        except ValueError:
            hidden += 1
            continue
        if since <= timestamp <= since + datetime.timedelta(seconds=WINDOW_SECONDS + 300):
            events.append(event(match.group(2), utc(timestamp), 'freeradius_file', (*identity, offset)))
    return events, truncated, hidden


def journal_bytes(timeout=1.25):
    """Bound bytes while the subprocess runs, including oversized MESSAGE fields."""
    process = subprocess.Popen(['/usr/bin/journalctl', '--unit=' + UNIT, '--since=-24 hours', '--lines=100',
                                '--output=json', '--output-fields=__REALTIME_TIMESTAMP,__MONOTONIC_TIMESTAMP,_SYSTEMD_UNIT,UNIT,MESSAGE',
                                '--no-pager', '--quiet'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'},
                               close_fds=True, shell=False)
    content = bytearray()
    deadline = time.monotonic() + timeout
    selector = selectors.DefaultSelector()
    truncated = False
    try:
        selector.register(process.stdout, selectors.EVENT_READ)
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('Source observation timed out')
            for key, _ in selector.select(remaining):
                chunk = os.read(key.fd, min(65536, MAX_BYTES + 1 - len(content)))
                if not chunk:
                    selector.unregister(key.fileobj)
                    continue
                content.extend(chunk)
                if len(content) > MAX_BYTES:
                    truncated = True
                    process.kill()
                    selector.unregister(key.fileobj)
                    break
        process.wait(timeout=max(0.01, deadline - time.monotonic()))
        if not truncated and process.returncode != 0:
            raise ValueError('Source observation failed')
        data = bytes(content[:MAX_BYTES])
        if truncated:
            data = data.rsplit(b'\n', 1)[0] if b'\n' in data else b''
        return data, truncated
    finally:
        selector.close()
        if process.poll() is None:
            process.kill()
        process.wait(timeout=0.25)
        process.stdout.close()


def read_journal(since):
    content, truncated = journal_bytes()
    events, hidden = [], 0
    for index, line in enumerate(content.splitlines()):
        if len(line) > MAX_LINE:
            hidden += 1
            continue
        try:
            value = json.loads(line)
            if not isinstance(value, dict) or value.get('_SYSTEMD_UNIT') != UNIT and value.get('UNIT') != UNIT:
                raise ValueError('Unsupported entry')
            micros = value.get('__REALTIME_TIMESTAMP')
            monotonic = value.get('__MONOTONIC_TIMESTAMP', '')
            if not isinstance(micros, str) or not re.fullmatch(r'\d{1,18}', micros) or not isinstance(monotonic, str) or not re.fullmatch(r'\d{0,18}', monotonic):
                raise ValueError('Invalid timestamp')
            timestamp = datetime.datetime.fromtimestamp(int(micros) / 1000000, datetime.timezone.utc)
            message = value.get('MESSAGE')
            if not isinstance(message, str):
                raise ValueError('Unsupported message')
        except (ValueError, TypeError, OverflowError, OSError):
            hidden += 1
            continue
        if since <= timestamp <= since + datetime.timedelta(seconds=WINDOW_SECONDS + 300):
            events.append(event(message, utc(timestamp), 'freeradius_journal', (micros, monotonic, index)))
    return events, truncated, hidden


def snapshot():
    observed = datetime.datetime.now(datetime.timezone.utc)
    since = observed - datetime.timedelta(seconds=WINDOW_SECONDS)
    events, truncated, hidden = [], False, 0
    coverage = {'since': utc(since), 'maximum_events': MAX_EVENTS, 'truncated': False, 'sanitized': True,
                'file': 'unavailable', 'journal': 'unavailable', 'hidden_lines': 0}
    for name, read in (('file', read_file), ('journal', read_journal)):
        try:
            values, limited, withheld = read(since)
            events.extend(values)
            truncated = truncated or limited
            hidden += withheld
            coverage[name] = 'available'
        except FileNotFoundError:
            coverage[name] = 'missing'
        except (OSError, ValueError, TypeError, subprocess.SubprocessError, TimeoutError):
            pass
    events.sort(key=lambda value: (value['event_at'], value['id']), reverse=True)
    coverage['truncated'] = truncated or len(events) > MAX_EVENTS
    coverage['hidden_lines'] = min(hidden, 1000000)
    return {'supported': True, 'observed_at': utc(observed), 'events': events[:MAX_EVENTS], 'coverage': coverage}


def main():
    if len(sys.argv) != 1 or os.geteuid() != 0:
        return 2
    try:
        value = snapshot()
        output = json.dumps(value, separators=(',', ':'), ensure_ascii=True).encode()
        if len(output) > 65536:
            return 1
        sys.stdout.buffer.write(output + b'\n')
        return 0
    except Exception:
        # Never print an exception: OS errors can include sensitive source text.
        return 1


if __name__ == '__main__':
    sys.exit(main())
