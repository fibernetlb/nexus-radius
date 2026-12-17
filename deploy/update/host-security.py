#!/usr/bin/python3
"""Fixed RADIUS host policy operations. Input is data only, never executable options."""
import datetime as dt
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import platform
import re
import stat
import subprocess
import sys
import time
import uuid


STATE = Path('/var/lib/accel-radius-updates/network-guard.json')
UNIT = Path('/etc/systemd/system/nexus-radius-guard.service')
APT = Path('/etc/apt/apt.conf.d/99nexus-radius-security')
TIMERS = ('apt-daily.timer', 'apt-daily-upgrade.timer')
NFT = '/usr/sbin/nft'
SYSTEMCTL = '/usr/bin/systemctl'
TABLE = 'nexus_radius_guard'
MAX_SECONDS = 90
UNIT_TEXT = """[Unit]
Description=Nexus RADIUS confirmed network restrictions
DefaultDependencies=no
After=local-fs.target nftables.service
Before=network-pre.target nexus-radius.service nexus-freeradius.service
Wants=network-pre.target
ConditionPathExists=/var/lib/accel-radius-updates/network-guard.json

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -B /opt/accel-radius/deploy/update/host-security.py --boot
NoNewPrivileges=yes
CapabilityBoundingSet=CAP_NET_ADMIN
ProtectSystem=strict
ProtectHome=yes
RestrictAddressFamilies=AF_NETLINK AF_UNIX
UMask=0077

[Install]
WantedBy=multi-user.target
"""
APT_TEXT = """// Nexus RADIUS. Keep the host's existing approved origins and include Ubuntu security.
APT::Periodic::Enable "1";
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Allowed-Origins:: "Ubuntu:${distro_codename}-security";
Unattended-Upgrade::Automatic-Reboot "false";
"""


class PolicyError(Exception):
    pass


def run(*argv, content=None):
    return subprocess.run(list(argv), text=True, input=content, timeout=5, check=True,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'},
                          shell=False, close_fds=True).stdout


def load_file(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink != 1 or info.st_size > 65536:
        raise PolicyError('failed')
    return path.read_text(encoding='utf-8')


def atomic(path, text, mode=0o600):
    scratch = path.with_name('.' + path.name + '.' + uuid.uuid4().hex)
    try:
        with scratch.open('x', encoding='utf-8') as stream:
            stream.write(text)
            os.fchmod(stream.fileno(), mode)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(scratch, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        scratch.unlink(missing_ok=True)


def settings():
    raw = load_file(STATE)
    if not raw:
        return {'active': None, 'pending': None}
    value = json.loads(raw)
    if not isinstance(value, dict) or set(value) != {'active', 'pending'}:
        raise PolicyError('failed')
    if value['active'] is not None:
        value['active'] = policy(**value['active'])
    return value


def address(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9a-fA-F:.]{2,45}', value):
        raise ValueError('address')
    ip = ipaddress.ip_address(value)
    if ip.is_multicast or ip.is_unspecified or getattr(ip, 'ipv4_mapped', None):
        raise ValueError('address')
    return ip


def sources(values):
    if not isinstance(values, list) or not 1 <= len(values) <= 256:
        raise ValueError('addresses')
    return sorted({str(address(raw)) for raw in values})


def policy(management, nas, exporters):
    if not isinstance(management, list) or not 1 <= len(management) <= 32:
        raise ValueError('management')
    networks = []
    for item in management:
        if not isinstance(item, str) or not re.fullmatch(r'[0-9a-fA-F:.]{2,45}(/\d{1,3})?', item):
            raise ValueError('network')
        network = ipaddress.ip_network(item, strict=True)
        if network.prefixlen < (8 if network.version == 4 else 16) or network.is_multicast or network.is_loopback:
            raise ValueError('network')
        networks.append(str(network))
    return {'management': sorted(set(networks)), 'nas': sources(nas), 'exporters': sources(exporters)}


def policy_id(value):
    return 'profile_' + hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()[:16]


def allow_chain(name, values):
    rules = [f'  chain {name} {{']
    for family, key in ((4, 'ip'), (6, 'ip6')):
        # A host entered alongside its enclosing subnet must not create an
        # overlapping interval in nft's anonymous set.
        items = [ipaddress.ip_network(x) for x in values if ipaddress.ip_network(x).version == family]
        allowed = [str(net.network_address) if net.num_addresses == 1 else str(net)
                   for net in ipaddress.collapse_addresses(items)]
        if allowed:
            rules.append('    ' + key + ' saddr { ' + ', '.join(allowed) + ' } return')
    rules.extend(['    drop', '  }'])
    return rules


def batch(active, trial=None, replace=False):
    lines = ['delete table inet ' + TABLE] if replace else []
    if not active and not trial:
        return '\n'.join(lines) + '\n'
    lines.extend(['table inet ' + TABLE + ' {', '  chain nexus_guard_v1 { }'])
    if active:
        active = policy(**active)
        lines.append('  chain ' + policy_id(active) + ' { }')
        for name, field in [('nx_dashboard', 'management'), ('nx_radius', 'nas'), ('nx_flow', 'exporters')]:
            lines.extend(allow_chain(name, active[field]))
    if trial:
        trial = policy(**trial)
        # Only HTTPS changes in a trial. The kernel expires this set even
        # during a broker crash. Previously confirmed rules then apply again.
        lines.extend(['  set preview_ports {', '    type inet_service', '    flags timeout',
                      f'    timeout {MAX_SECONDS}s', '    elements = { 443 }', '  }'])
        lines.extend(allow_chain('preview_' + policy_id(trial), trial['management']))
    lines.extend(['  chain nexus_input {', '    type filter hook input priority -5; policy accept;',
                  '    iifname "lo" return'])
    if trial:
        lines.append('    tcp dport @preview_ports goto preview_' + policy_id(trial))
    if active:
        lines.extend(['    tcp dport 443 jump nx_dashboard', '    udp dport { 1812, 1813 } jump nx_radius',
                      '    udp dport 2055 jump nx_flow'])
    return '\n'.join(lines + ['  }', '}', ''])


def observe():
    names = run(NFT, 'list', 'tables').splitlines()
    if 'table inet ' + TABLE not in names:
        return ''
    current = run(NFT, '-n', 'list', 'table', 'inet', TABLE)
    if 'chain nexus_guard_v1 {' not in current:
        raise PolicyError('nft')
    return current


def apply(active, trial=None):
    data = batch(active, trial, bool(observe()))
    if data.strip():
        run(NFT, '--check', '-f', '-', content=data)
        run(NFT, '-f', '-', content=data)


def enable_boot():
    old = load_file(UNIT)
    if old is not None and old != UNIT_TEXT:
        raise PolicyError('nft')
    if old is None:
        atomic(UNIT, UNIT_TEXT, 0o644)
    run(SYSTEMCTL, 'daemon-reload')
    run(SYSTEMCTL, 'enable', UNIT.name)


def updates_enabled():
    try:
        if load_file(APT) != APT_TEXT:
            return False
        for name in TIMERS:
            run(SYSTEMCTL, 'is-enabled', '--quiet', name)
            run(SYSTEMCTL, 'is-active', '--quiet', name)
        options = run('/usr/bin/apt-config', 'shell', 'E', 'APT::Periodic::Enable',
                      'P', 'APT::Periodic::Update-Package-Lists', 'U', 'APT::Periodic::Unattended-Upgrade',
                      'R', 'Unattended-Upgrade::Automatic-Reboot')
        return set(options.splitlines()) == {"E='1'", "P='1'", "U='1'", "R='false'"}
    except (OSError, subprocess.SubprocessError, PolicyError):
        return False


def enable_updates():
    if platform.freedesktop_os_release().get('ID') != 'ubuntu' or not os.access('/usr/bin/unattended-upgrade', os.X_OK):
        raise PolicyError('apt')
    old = load_file(APT)
    if old is not None and old != APT_TEXT:
        raise PolicyError('apt')
    if old is None:
        atomic(APT, APT_TEXT, 0o644)
    try:
        run(SYSTEMCTL, 'enable', '--now', *TIMERS)
        if not updates_enabled():
            raise PolicyError('apt')
    except (OSError, subprocess.SubprocessError, PolicyError):
        if old is None:
            APT.unlink(missing_ok=True)
        raise PolicyError('apt') from None

def status(saved, request, pending, now):
    active = saved['active']
    try:
        live = observe() if active else ''
    except (PolicyError, OSError, subprocess.SubprocessError):
        live = ''
    applied = bool(active and 'chain ' + policy_id(active) + ' {' in live)
    stale = bool(active and (not applied or sorted(set(request['nas'])) != active['nas']
                             or sorted(set(request['exporters'])) != active['exporters']))
    preview = None
    if pending:
        preview = {'id': pending['id'], 'management': pending['profile']['management'],
                   'seconds_remaining': int(max(0, pending['deadline'] - now)),
                   'can_confirm': request['peer'] == pending['peer'] and request['operator'] == pending['operator'],
                   'expires_at': pending['expires_at']}
    return {'firewall': applied, 'management': active['management'] if active else [],
            'stale': stale, 'updates': updates_enabled(), 'pending': preview}


def transact(data, boot_id, now):
    expected = {'action', 'peer', 'operator', 'nas', 'exporters'}
    actions = {'stage': {'management'}, 'cancel': {'id'}, 'confirm': {'id'}, 'updates': set(), 'disable': set(), 'status': set()}
    if not isinstance(data, dict) or not isinstance(data.get('action'), str) or data['action'] not in actions:
        raise ValueError('action')
    action = data['action']
    if set(data) != (expected | actions[action]) or not isinstance(data['operator'], str) or not 1 <= len(data['operator']) <= 128:
        raise ValueError('fields')
    if any(not isinstance(data[k], list) or any(not isinstance(x, str) for x in data[k]) for k in ('nas', 'exporters')):
        raise ValueError('addresses')
    saved = settings()
    pending = saved['pending']
    if pending and (pending['boot'] != boot_id or pending['deadline'] <= now):
        pending = None
    if action == 'status':
        return status(saved, data, pending, now)
    if action == 'updates':
        enable_updates()
        return status(saved, data, pending, now)
    if action in ('confirm', 'cancel'):
        if not pending or pending['id'] != data['id']:
            raise PolicyError('stale')
    elif pending:
        raise PolicyError('busy')
    active = saved['active']
    if action in ('stage', 'confirm'):
        current = address(data['peer'])
        profile = policy(data['management'] if action == 'stage' else pending['profile']['management'],
                         data['nas'], data['exporters'])
        if current.is_loopback or not any(current in ipaddress.ip_network(x) for x in profile['management']):
            raise PolicyError('peer')
        if action == 'stage':
            pending = {'id': str(uuid.uuid4()), 'profile': profile, 'operator': data['operator'], 'peer': data['peer'],
                       'boot': boot_id, 'deadline': now + MAX_SECONDS,
                       'expires_at': (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=MAX_SECONDS)).isoformat()}
            apply(active, profile)
            try:
                atomic(STATE, json.dumps({'active': active, 'pending': pending}))
            except OSError:
                apply(active)
                raise
            return status(saved, data, pending, now)
        if (profile != pending['profile'] or pending['operator'] != data['operator'] or pending['peer'] != data['peer']
                or 'chain preview_' + policy_id(profile) + ' {' not in observe()):
            raise PolicyError('stale')
        enable_boot()
        try:
            run(NFT, 'get', 'element', 'inet', TABLE, 'preview_ports', '{', '443', '}')
        except subprocess.CalledProcessError:
            raise PolicyError('stale') from None
        new_active = profile
    elif action == 'disable':
        new_active = None
    else:
        new_active = active  # cancel
    updated = {'active': new_active, 'pending': None}
    apply(new_active)
    try:
        if new_active and 'chain ' + policy_id(new_active) + ' {' not in observe():
            raise PolicyError('nft')
        atomic(STATE, json.dumps(updated))
    except (OSError, subprocess.SubprocessError, PolicyError):
        apply(active)
        raise
    return status(updated, data, None, now)


def main():
    if sys.argv[1:] == ['--boot']:
        active = settings()['active']
        if active:
            apply(active)
        return
    if sys.argv[1:]:
        raise SystemExit(1)
    data = None
    try:
        raw = sys.stdin.buffer.read(32769)
        if len(raw) > 32768:
            raise ValueError('oversized input')
        data = json.loads(raw)
        result = transact(data, Path('/proc/sys/kernel/random/boot_id').read_text().strip(), time.monotonic())
    except PolicyError as error:
        result = {'error': str(error)}
    except (ValueError, TypeError, KeyError):
        result = {'error': 'invalid'}
    except (OSError, subprocess.SubprocessError):
        result = {'error': 'apt' if isinstance(data, dict) and data.get('action') == 'updates' else 'nft'}
    print(json.dumps(result))


if __name__ == '__main__':
    main()
