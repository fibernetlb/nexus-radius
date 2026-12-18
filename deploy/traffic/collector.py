#!/usr/bin/python3
"""Unprivileged pinned-HTTPS NAS counter cache; no database or saved credentials."""
import base64
import datetime as dt
import hashlib
import hmac
import http.client
import http.server
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import signal
import socket
import socketserver
import ssl
import stat
import struct
import sys
import threading
import time
import uuid

CONFIG = Path('/etc/accel-radius-traffic/collector.json')
CA = Path('/etc/accel-radius-traffic/nas-ca.pem')
STATE = Path('/var/lib/accel-radius-traffic/state.json')
SOCKET = '/run/accel-radius-traffic/control.sock'
MAX_BYTES = 4 * 1024 * 1024
MAX_ROWS = 10000
SOURCES_TIMEOUT = 2.5
MAX_UINT = 2**64 - 1
MAX_RATE = 9007199254740991
ERRORS = {'unreachable', 'authentication_failed', 'protocol_error', 'configuration_error'}


class CollectorError(Exception):
    def __init__(self, code, status=503):
        self.code, self.status = code, status
        super().__init__(code)


def need(value, code='protocol_error', status=503):
    if not value:
        raise CollectorError(code, status)


def stamp():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def encode(value):
    return json.dumps(value, ensure_ascii=True, separators=(',', ':'), allow_nan=False).encode()


def decode(raw):
    def unique(items):
        out = {}
        for key, value in items:
            need(key not in out)
            out[key] = value
        return out
    try:
        return json.loads(raw, object_pairs_hook=unique, parse_constant=lambda _: (_ for _ in ()).throw(CollectorError('protocol_error')))
    except CollectorError:
        raise
    except Exception:
        raise CollectorError('protocol_error') from None


def exact(value, fields):
    need(type(value) is dict and set(value) == set(fields))


def integer(value, minimum, maximum):
    need(type(value) is int and minimum <= value <= maximum)
    return value


def uint(value):
    need(type(value) is str and re.fullmatch(r'0|[1-9][0-9]{0,19}', value) is not None)
    return integer(int(value), 0, MAX_UINT)


def identity(value):
    exact(value, ('instance', 'sid', 'username'))
    integer(value['instance'], 1, 38)
    need(type(value['sid']) is str and re.fullmatch(r'[!-~]{1,128}', value['sid']) is not None and '|' not in value['sid'])
    username = value['username']
    try:
        valid_username = type(username) is str and 0 < len(username.encode('utf-8', 'strict')) <= 253 and not re.search(r'[\x00-\x1f\x7f-\x9f]', username)
    except UnicodeError:
        valid_username = False
    need(valid_username)
    return value


def source_address(value, *, route=False):
    need(type(value) is str and len(value) <= 45 and '%' not in value)
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        raise CollectorError('protocol_error') from None
    need(str(address) == value and not address.is_unspecified and not address.is_multicast)
    if route:
        need(value != '255.255.255.255' and not getattr(address, 'ipv4_mapped', None))


def source_inventory(value):
    """Accept complete legacy inventories or schema 2 with scoped session owners."""
    need(type(value) is dict)
    owners = 'schema' in value
    exact(value, ('schema', 'instances') if owners else ('instances',))
    if owners:
        integer(value['schema'], 2, 2)
    need(type(value['instances']) is list and len(value['instances']) == 38)
    fields = ('instance', 'target', 'local_known', 'local') + (('radius',) if owners else ())
    count = 0
    for expected, item in enumerate(value['instances'], 1):
        exact(item, fields)
        integer(item['instance'], expected, expected)
        if item['target'] is not None:
            source_address(item['target'])
        need(type(item['local_known']) is bool)
        need(item['local_known'] or not item['local'])
        # Keep the two types of evidence independent. Conflicting local and
        # RADIUS records must reach the directory for explicit conflict display.
        for kind in (('local', 'radius') if owners else ('local',)):
            entries = item[kind]
            need(type(entries) is list and len(entries) <= 5000)
            count += len(entries)
            need(count <= MAX_ROWS)
            seen = set()
            for marker in entries:
                exact(marker, ('sid', 'username', 'ip', 'owner') if kind == 'radius' else ('sid', 'username'))
                identity({'instance': expected, 'sid': marker['sid'], 'username': marker['username']})
                need(marker['sid'] not in seen)
                seen.add(marker['sid'])
                if kind == 'radius':
                    source_address(marker['ip'], route=True)
                    source_address(marker['owner'], route=True)
    return value


def frame(value):
    exact(value, ('schema', 'epoch', 'sequence', 'enabled', 'frame_age_ns', 'instances'))
    need(value['schema'] == 1 and type(value['schema']) is int and type(value['enabled']) is bool)
    age = uint(value['frame_age_ns'])
    need(age < 4_000_000_000 and (value['enabled'] or age == 0))
    try:
        need(str(uuid.UUID(value['epoch'])) == value['epoch'])
    except Exception:
        raise CollectorError('protocol_error') from None
    integer(value['sequence'], 0, MAX_RATE)
    need(type(value['instances']) is list and len(value['instances']) == (38 if value['enabled'] else 0))
    interfaces, count = set(), 0
    for expected, item in enumerate(value['instances'], 1):
        exact(item, ('instance', 'status', 'sample_ns', 'span_ns', 'error_code', 'sessions'))
        need(item['instance'] == expected and type(item['instance']) is int and item['status'] in ('ok', 'unavailable'))
        uint(item['sample_ns']); need(uint(item['span_ns']) <= 2_000_000_000)
        need(type(item['sessions']) is list and len(item['sessions']) <= 5000)
        if item['status'] != 'ok':
            need(item['sessions'] == [] and item['error_code'] in ('CLI_TIMEOUT', 'CLI_UNAVAILABLE', 'CLI_PROTOCOL', 'INTERFACE_UNAVAILABLE', 'LIMIT_EXCEEDED'))
        else:
            need(item['error_code'] is None)
        seen = set()
        for row in item['sessions']:
            exact(row, ('ifname', 'ifindex', 'sid', 'username', 'ip', 'rx_bytes', 'tx_bytes'))
            identity({'instance': expected, 'sid': row['sid'], 'username': row['username']})
            need(type(row['ifname']) is str and re.fullmatch(r'ppp[0-9]{1,12}', row['ifname']) is not None and len(row['ifname']) <= 15)
            integer(row['ifindex'], 1, 2**32-1)
            need(row['sid'] not in seen and row['ifname'] not in interfaces)
            seen.add(row['sid']); interfaces.add(row['ifname'])
            try:
                need(str(ipaddress.ip_address(row['ip'])) == row['ip'])
            except Exception:
                raise CollectorError('protocol_error') from None
            uint(row['rx_bytes']); uint(row['tx_bytes']); count += 1
    need(count <= MAX_ROWS)
    return value


def private_file(path, owner, mode, maximum):
    before = path.lstat()
    need(stat.S_ISREG(before.st_mode) and not stat.S_ISLNK(before.st_mode) and before.st_nlink == 1 and stat.S_IMODE(before.st_mode) == mode and before.st_uid == owner and before.st_size <= maximum, 'configuration_error')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        opened = os.fstat(stream.fileno())
        need((opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns) == (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns), 'configuration_error')
        raw = stream.read(maximum+1)
    need(len(raw) <= maximum, 'configuration_error')
    return raw


def protected_parents(path):
    for parent in reversed(path.parents):
        info = parent.lstat()
        need(stat.S_ISDIR(info.st_mode) and not stat.S_ISLNK(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022, 'configuration_error')


def load_config():
    protected_parents(CONFIG); protected_parents(CA)
    value = decode(private_file(CONFIG, 0, 0o640, 4096))
    exact(value, ('schema', 'host', 'port', 'tls_server_name', 'certificate_sha256'))
    need(value['schema'] == 1, 'configuration_error')
    try:
        need(str(ipaddress.ip_address(value['host'])) == value['host'], 'configuration_error')
    except Exception:
        raise CollectorError('configuration_error') from None
    integer(value['port'], 1, 65535)
    need(type(value['tls_server_name']) is str and re.fullmatch(r'[A-Za-z0-9.-]{1,253}',value['tls_server_name']) is not None,'configuration_error')
    need(type(value['certificate_sha256']) is str and re.fullmatch(r'[a-f0-9]{64}', value['certificate_sha256']) is not None, 'configuration_error')
    private_file(CA, 0, 0o644, 65536)
    return value


class RadiusFlag:
    def __init__(self, path=STATE):
        self.path = path

    def read(self):
        parent = self.path.parent.lstat()
        need(stat.S_ISDIR(parent.st_mode) and not stat.S_ISLNK(parent.st_mode) and parent.st_uid == os.getuid() and stat.S_IMODE(parent.st_mode) == 0o700, 'configuration_error')
        try:
            value = decode(private_file(self.path, os.getuid(), 0o600, 128))
        except FileNotFoundError:
            return False
        exact(value, ('schema', 'radius_enabled'))
        need(value['schema'] == 1 and type(value['radius_enabled']) is bool, 'configuration_error')
        return value['radius_enabled']

    def write(self, enabled):
        need(type(enabled) is bool, 'invalid_request', 400)
        self.read()
        temporary = self.path.parent / ('.enabled-' + uuid.uuid4().hex)
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(fd, 'wb') as stream:
                stream.write(encode({'schema': 1, 'radius_enabled': enabled})+b'\n'); stream.flush(); os.fsync(stream.fileno())
            os.replace(temporary, self.path)
            parent = os.open(self.path.parent, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)
        finally:
            if temporary.exists():
                temporary.unlink()


class NamedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, port, server_name, **options):
        super().__init__(host,port,**options)
        self.server_name=server_name
    def connect(self):
        # TCP destination and TLS identity are independently root-pinned. Existing
        # NAS certificates may name localhost while TCP uses the registered IP.
        self.sock=self._create_connection((self.host,self.port),self.timeout,self.source_address)
        self.sock=self._context.wrap_socket(self.sock,server_hostname=self.server_name)


class NASHTTP:
    def __init__(self, config, ca=CA, context=None, timeout=1.5):
        self.config, self.connection, self.port = config, None, None
        self.context = context if context is not None else ssl.create_default_context(cafile=str(ca))
        self.context.check_hostname = True
        self.context.verify_mode = ssl.CERT_REQUIRED
        self.timeout = timeout
        self.lock = threading.Lock()

    def close(self):
        if self.connection:
            self.connection.close(); self.connection = None

    def request(self, method, path, credentials, body=None, diagnostic=False):
        need((method, path) in {('GET','/nexus-api/v1/status'),('GET','/nexus-api/v1/counters'),('GET','/nexus-api/v1/sources'),('PATCH','/nexus-api/v1/settings'),('POST','/nexus-api/v1/ping'),('POST','/nexus-api/v1/torch')}, 'invalid_request', 400)
        if diagnostic:
            # A finite probe must not hold the shared sampler connection/lock.
            # Reuse the immutable verified TLS context, never its live socket.
            isolated = NASHTTP(self.config, context=self.context, timeout=SOURCES_TIMEOUT if path.endswith('/sources') else 6)
            try:
                return isolated.request(method, path, credentials, body)
            finally:
                isolated.close()
        with self.lock:
            try:
                port=credentials['port']
                if self.connection is not None and self.port!=port:
                    self.close()
                if self.connection is None:
                    self.connection = NamedHTTPSConnection(self.config['host'],port,self.config['tls_server_name'],timeout=self.timeout,context=self.context)
                    self.port=port
                connection = self.connection
                if connection.sock is None:
                    connection.connect()
                digest = hashlib.sha256(connection.sock.getpeercert(binary_form=True)).hexdigest()
                need(hmac.compare_digest(digest, self.config['certificate_sha256']), 'configuration_error')
                secret = base64.b64encode((credentials['username']+':'+credentials['password']).encode()).decode('ascii')
                headers = {'Authorization':'Basic '+secret, 'Accept':'application/json'}
                payload = None if body is None else encode(body)
                if payload is not None:
                    headers['Content-Type'] = 'application/json'
                connection.request(method, path, body=payload, headers=headers)
                response = connection.getresponse(); maximum = MAX_BYTES if path.endswith(('/counters','/sources')) else 256*1024
                raw = response.read(maximum+1)
                need(len(raw) <= maximum)
                if response.status == 401:
                    raise CollectorError('authentication_failed')
                if response.status==503 and path.endswith('/counters') and decode(raw)=={'error':'counters_unavailable'}:
                    raise CollectorError('counters_unavailable')
                if response.status != 200:
                    raise CollectorError('unreachable')
                need(response.getheader('Content-Type','').split(';')[0].strip() == 'application/json')
                return decode(raw)
            except CollectorError:
                self.close(); raise
            except Exception:
                self.close(); raise CollectorError('unreachable') from None


class CounterCache:
    def __init__(self, clock=time.monotonic, wall=stamp):
        self.clock, self.wall = clock, wall
        self.clear()

    def clear(self):
        self.epoch, self.sequence, self.received, self.observed = None, None, None, None
        self.previous, self.items, self.ok, self.failed = {}, [], 0, 0

    def consume(self, value, round_trip_seconds=0, receipt=None):
        if receipt is None:
            wall = self.wall()
            receipt = (self.clock(), wall)
        need(type(receipt) is tuple and len(receipt)==2 and type(receipt[0]) in (int,float) and math.isfinite(receipt[0]) and type(receipt[1]) is str)
        value = frame(value)
        need(type(round_trip_seconds) in (int,float) and math.isfinite(round_trip_seconds) and round_trip_seconds >= 0)
        age = uint(value['frame_age_ns'])/1e9 + round_trip_seconds
        need(age < 4, 'counters_unavailable')
        if self.epoch == value['epoch']:
            need(value['sequence'] >= self.sequence)
            if value['sequence'] == self.sequence and value['enabled']:
                return  # Repeated HTTP cache reads never renew measurement freshness.
        else:
            self.previous = {}
        self.epoch, self.sequence = value['epoch'], value['sequence']
        # Treat the entire HTTPS round trip as additional age. This deliberately
        # includes outbound latency rather than claiming a newer capture time.
        self.received = receipt[0] - age
        wall = dt.datetime.fromisoformat(receipt[1].replace('Z','+00:00'))
        self.observed = (wall-dt.timedelta(seconds=age)).isoformat(timespec='milliseconds').replace('+00:00','Z')
        previous, self.previous, self.items = self.previous, {}, []
        self.ok = self.failed = 0
        for entry in value['instances']:
            if entry['status'] != 'ok':
                self.failed += 1; continue
            self.ok += 1; sample_ns = uint(entry['sample_ns'])
            for row in entry['sessions']:
                key = (entry['instance'], row['sid'], row['username'], row['ifname'], row['ifindex'])
                rx, tx = uint(row['rx_bytes']), uint(row['tx_bytes'])
                old = previous.get(key); up = down = elapsed = None
                if old is not None:
                    need(sample_ns > old[0])
                    seconds = (sample_ns-old[0])/1e9
                    if 0.2 <= seconds <= 4 and rx >= old[1] and tx >= old[2]:
                        upload, download = 8*(rx-old[1])/seconds, 8*(tx-old[2])/seconds
                        if all(math.isfinite(rate) and 0 <= rate <= MAX_RATE for rate in (upload, download)):
                            up, down, elapsed = upload, download, seconds
                self.previous[key] = (sample_ns, rx, tx)
                self.items.append({'instance':entry['instance'],'sid':row['sid'],'username':row['username'],'ifname':row['ifname'],'ifindex':row['ifindex'],'ip':row['ip'],'download_bps':down,'upload_bps':up,'interval_seconds':elapsed,'observed_at':self.observed})

    def snapshot(self):
        fresh = self.received is not None and 0 <= self.clock()-self.received < 4
        try:
            wall = dt.datetime.fromisoformat(self.wall().replace('Z','+00:00'))
            observed = dt.datetime.fromisoformat(self.observed.replace('Z','+00:00'))
            wall_age = (wall-observed).total_seconds()
            fresh = fresh and 0 <= wall_age < 4
        except (AttributeError,TypeError,ValueError,OverflowError):
            fresh = False
        rows = [dict(row) for row in self.items]
        if not fresh:
            for row in rows:
                row.update(download_bps=None, upload_bps=None, interval_seconds=None)
        return {'observed_at':self.observed,'items':rows,'epoch':self.epoch,'sequence':self.sequence,'instances_ok':self.ok if fresh else 0}, fresh


def diagnostic_result(kind, value):
    # The NAS returns typed metadata only. Reproject once more at the collector.
    if kind == 'ping':
        exact(value, ('at','reachable','rtt_ms','bytes','ttl'))
        need(type(value['reachable']) is bool)
        for name, maximum in (('rtt_ms',5000),('bytes',65535),('ttl',255)):
            number = value[name]
            need(number is None or type(number) in (int,float) and math.isfinite(number) and 0 <= number <= maximum)
    else:
        exact(value, ('at','flows','packets','sample_seconds','packet_limit','limited'))
        integer(value['packets'],0,512); need(value['packet_limit']==512 and type(value['limited']) is bool and type(value['sample_seconds']) in (int,float) and 0 < value['sample_seconds'] <= 5)
        need(type(value['flows']) is list and len(value['flows']) <= 100)
        for row in value['flows']:
            exact(row, ('src','dst','protocol','src_port','dst_port','upload_bps','download_bps','packets'))
            try:
                need(all(str(ipaddress.ip_address(row[key])) == row[key] for key in ('src','dst')))
            except Exception:
                raise CollectorError('protocol_error') from None
            need(type(row['protocol']) is str and re.fullmatch(r'[a-z0-9-]{1,16}',row['protocol']) is not None)
            for key in ('src_port','dst_port'):
                need(row[key] is None or type(row[key]) is int and 0 <= row[key] <= 65535)
            for key in ('upload_bps','download_bps'):
                need(type(row[key]) in (int,float) and math.isfinite(row[key]) and 0 <= row[key] <= MAX_RATE)
            integer(row['packets'],1,512)
    need(type(value['at']) is str and re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z',value['at']) is not None)
    return value


class Collector:
    def __init__(self, config, flag, http, clock=time.monotonic):
        self.config, self.flag, self.http, self.clock = config, flag, http, clock
        self.lock, self.operation = threading.RLock(), threading.Lock()
        self.source_read = threading.Lock()
        self.credentials, self.nas_enabled, self.error = None, None, None
        self.radius_enabled = flag.read()
        self.contact = None
        self.demand=None
        self.health_wake=None
        self.cache = CounterCache(clock)
        self.stop, self.wake = threading.Event(),threading.Event()

    def set_credentials(self, body):
        try:
            exact(body, ('username','password','port','revision'))
        except CollectorError:
            self.clear_credentials();raise CollectorError('invalid_request',400) from None
        valid = type(body['username']) is str and re.fullmatch(r'[A-Za-z0-9._@-]{1,64}', body['username']) is not None and type(body['password']) is str and 16 <= len(body['password']) <= 256 and ':' not in body['username'] and not re.search(r'[\x00-\x1f\x7f]',body['password']) and type(body['port']) is int and 1<=body['port']<=65535 and type(body['revision']) is str and re.fullmatch(r'[A-Za-z0-9:._-]{1,160}',body['revision']) is not None
        if not valid:
            self.clear_credentials(); raise CollectorError('configuration_error', 400)
        with self.lock:
            if self.credentials != body:
                self.credentials = dict(body); self.cache.clear(); self.contact = None; self.nas_enabled = None; self.error = None; self.wake.set()
        return self.status()

    def clear_credentials(self):
        with self.lock:
            self.credentials = None; self.cache.clear(); self.contact = None; self.nas_enabled = None; self.error = None; self.wake.set()

    def _nas_reachable(self):
        now = self.clock()
        active = self.radius_enabled and self.demand is not None and 0 <= now-self.demand < 4
        return self.contact is not None and 0 <= now-self.contact < (4 if active else 15)

    def status(self,refresh=False):
        with self.lock:
            if refresh and self.credentials is not None and (self.health_wake is None or self.clock()-self.health_wake>=10):
                self.health_wake=self.clock();self.wake.set()
            reachable = self._nas_reachable()
            _, fresh = self.cache.snapshot()
            status = 'credentials_required' if self.credentials is None else 'disabled' if not self.radius_enabled else self.error if self.error else 'unreachable' if not reachable and self.contact is not None else 'connecting' if self.contact is None else 'nas_disabled' if self.nas_enabled is False else 'live' if fresh else 'stale'
            result = {'configured':True,'host':self.config['host'],'port':self.credentials['port'] if self.credentials else self.config['port'],'radius_enabled':self.radius_enabled,'nas_enabled':self.nas_enabled if reachable else None,'nas_reachable':reachable,'status':status,'interval_seconds':1,'has_credentials':self.credentials is not None}
            if self.credentials is not None:
                result['api_username'] = self.credentials['username']
            return result

    def snapshot(self):
        with self.lock:
            active=self.demand is not None and 0<=self.clock()-self.demand<4
            self.demand=self.clock()
            if not active:
                self.wake.set()
            result = self.status(); measurements, _ = self.cache.snapshot()
            if not self.radius_enabled or not result['nas_reachable'] or self.nas_enabled is not True:
                measurements['items'] = []
                measurements['instances_ok'] = 0
            result.update(measurements)
            return result

    def sources(self):
        # Inventory is requested only by the admin view. Never hold the cache
        # lock, monopolize the diagnostic slot, or renew counter demand for it.
        if not self.source_read.acquire(blocking=False):
            raise CollectorError('busy', 429)
        try:
            with self.lock:
                need(self.credentials is not None, 'credentials_required')
                need(self.radius_enabled and self.nas_enabled is True and self._nas_reachable(), 'telemetry_disabled', 409)
                credentials = dict(self.credentials)
            start = self.clock()
            result = source_inventory(self.http.request('GET', '/nexus-api/v1/sources', credentials, diagnostic=True))
            with self.lock:
                need(0 <= self.clock()-start < SOURCES_TIMEOUT, 'unreachable')
                need(credentials == self.credentials, 'configuration_error')
                need(self.radius_enabled and self.nas_enabled is True and self._nas_reachable(), 'telemetry_disabled', 409)
            return result
        except CollectorError:
            raise
        except Exception:
            raise CollectorError('unreachable') from None
        finally:
            self.source_read.release()

    def poll_once(self):
        with self.lock:
            credentials = None if self.credentials is None else dict(self.credentials)
            enabled = self.radius_enabled and self.demand is not None and 0<=self.clock()-self.demand<4
        if credentials is None:
            return
        remote=None
        try:
            remote = self.http.request('GET','/nexus-api/v1/status',credentials)
            exact(remote, ('enabled','interval_seconds','health')); need(type(remote['enabled']) is bool and remote['interval_seconds']==1)
            counters = None
            round_trip = 0
            receipt = None
            if enabled and remote['enabled']:
                requested = self.clock()
                counters = self.http.request('GET','/nexus-api/v1/counters',credentials)
                wall = self.cache.wall()
                received = self.clock()
                round_trip = received-requested
                receipt = (received,wall)
            with self.lock:
                if credentials != self.credentials:
                    return
                if counters is not None:
                    self.cache.consume(counters,round_trip,receipt)
                    remote['enabled']=counters['enabled']
                else:
                    self.cache.clear()
                self.nas_enabled = remote['enabled']; self.contact = self.clock(); self.error = None
        except Exception as error:
            with self.lock:
                if credentials == self.credentials:
                    if isinstance(error,CollectorError) and error.code=='counters_unavailable' and remote is not None:
                        self.error=None;self.contact=self.clock();self.nas_enabled=remote['enabled'];self.cache.clear()
                    else:
                        self.error = error.code if isinstance(error,CollectorError) and error.code in ERRORS else 'protocol_error'
                        self.contact = None; self.nas_enabled = None; self.cache.clear()

    def set_radius(self, enabled):
        self.flag.write(enabled)
        with self.lock:
            self.radius_enabled = enabled
            if not enabled:
                self.cache.clear()
            self.wake.set()
        return self.status()

    def remote_operation(self, kind, body):
        if not self.operation.acquire(blocking=False):
            raise CollectorError('busy', 429)
        try:
            with self.lock:
                credentials = None if self.credentials is None else dict(self.credentials)
            need(credentials is not None, 'credentials_required')
            if kind == 'enabled':
                exact(body, ('enabled',)); need(type(body['enabled']) is bool,'invalid_request',400)
                remote = self.http.request('PATCH','/nexus-api/v1/settings',credentials,body)
                exact(remote, ('enabled','interval_seconds','health')); need(type(remote['enabled']) is bool and remote['enabled']==body['enabled'])
                with self.lock:
                    need(credentials == self.credentials,'configuration_error')
                    self.nas_enabled = remote['enabled']; self.contact = self.clock(); self.error = None; self.cache.clear(); self.wake.set()
                return self.status()
            need(kind in ('ping','torch'),'invalid_request',400); identity(body)
            result = self.http.request('POST','/nexus-api/v1/'+kind,credentials,body,diagnostic=True)
            with self.lock:
                need(credentials == self.credentials,'configuration_error')
            return diagnostic_result(kind,result)
        except CollectorError:
            raise
        except Exception:
            raise CollectorError('unreachable') from None
        finally:
            self.operation.release()

    def loop(self):
        failures=0
        while not self.stop.is_set():
            start=self.clock();self.poll_once()
            with self.lock:
                failures=failures+1 if self.error else 0
                active=self.radius_enabled and self.demand is not None and 0<=self.clock()-self.demand<4
            normal=1 if active else 10
            delay=max(normal,min(30,2**min(failures,5))) if failures else normal
            if self.wake.wait(max(0.05,delay-(self.clock()-start))):
                failures=0;self.wake.clear()


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *args):
        pass
    def reply(self, status, value):
        raw = encode(value)
        if len(raw)>MAX_BYTES:
            status,raw = 503,encode({'error':'protocol_error'})
        self.send_response(status); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(raw))); self.send_header('Cache-Control','no-store'); self.end_headers(); self.wfile.write(raw)
    def read_body(self):
        length = self.headers.get('Content-Length','0')
        need(self.headers.get('Transfer-Encoding') is None and re.fullmatch(r'[0-9]{1,4}',length) is not None and int(length)<=4096,'invalid_request',400)
        if self.command in ('GET','DELETE'):
            need(int(length)==0,'invalid_request',400); return None
        need(self.headers.get('Content-Type','').split(';')[0].strip()=='application/json','invalid_request',400)
        try:
            return decode(self.rfile.read(int(length)))
        except CollectorError:
            raise CollectorError('invalid_request',400) from None
    def dispatch(self):
        try:
            body = self.read_body(); collector = self.server.collector
            if self.command=='GET' and self.path=='/status':
                result=collector.status(refresh=True)
            elif self.command=='GET' and self.path=='/snapshot':
                result=collector.snapshot()
            elif self.command=='GET' and self.path=='/sources':
                result=collector.sources()
            elif self.command=='POST' and self.path=='/credentials':
                result=collector.set_credentials(body)
            elif self.command=='DELETE' and self.path=='/credentials':
                collector.clear_credentials(); result=collector.status()
            elif self.command=='POST' and self.path in ('/radius/enabled','/nas/enabled'):
                exact(body,('enabled',));need(type(body['enabled']) is bool,'invalid_request',400)
                result=collector.set_radius(body['enabled']) if self.path=='/radius/enabled' else collector.remote_operation('enabled',body)
            elif self.command=='POST' and self.path in ('/ping','/torch'):
                result=collector.remote_operation(self.path[1:],body)
            else:
                raise CollectorError('invalid_request',404 if '?' in self.path or self.path not in ('/status','/snapshot','/sources','/credentials','/radius/enabled','/nas/enabled','/ping','/torch') else 405)
            self.reply(200,{'data':result})
        except CollectorError as error:
            self.reply(error.status,{'error':error.code})
        except Exception:
            self.reply(503,{'error':'unavailable'})
    do_GET=do_POST=do_DELETE=do_PATCH=do_PUT=do_HEAD=dispatch


class Server(socketserver.ThreadingMixIn,getattr(socketserver,'UnixStreamServer',object)):
    daemon_threads=True
    def __init__(self,listener,collector,app_uid):
        super().__init__(SOCKET,Handler,bind_and_activate=False);self.socket.close();self.socket=listener;self.server_address=SOCKET
        self.collector,self.app_uid,self.slots=collector,app_uid,threading.BoundedSemaphore(8)
    def verify_request(self,request,address):
        try:
            _,uid,_=struct.unpack('3i',request.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize('3i')))
            return uid==self.app_uid
        except Exception:
            return False
    def process_request(self,request,address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request);return
        request.settimeout(2)
        try:
            super().process_request(request,address)
        except Exception:
            self.slots.release();raise
    def process_request_thread(self,request,address):
        try:
            super().process_request_thread(request,address)
        finally:
            self.slots.release()
    def handle_error(self,request,address):
        pass


def main():
    import pwd
    need(sys.platform=='linux' and os.getuid()!=0 and os.environ.get('LISTEN_PID')==str(os.getpid()) and os.environ.get('LISTEN_FDS')=='1','configuration_error')
    app_uid=pwd.getpwnam('accel-radius').pw_uid;need(app_uid!=os.getuid(),'configuration_error')
    config=load_config();listener=socket.fromfd(3,socket.AF_UNIX,socket.SOCK_STREAM)
    need(listener.getsockname()==SOCKET,'configuration_error')
    collector=Collector(config,RadiusFlag(),NASHTTP(config));server=Server(listener,collector,app_uid)
    thread=threading.Thread(target=collector.loop,daemon=True);thread.start()
    def stop(*_):
        collector.stop.set();collector.wake.set();threading.Thread(target=server.shutdown,daemon=True).start()
    signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        collector.stop.set();collector.wake.set();server.server_close();thread.join(timeout=3);collector.http.close()


if __name__=='__main__':
    try:
        main()
    except Exception:
        # Never print exception text, private paths, Basic headers or NAS payloads.
        raise SystemExit('nexus_traffic_collector_unavailable')
