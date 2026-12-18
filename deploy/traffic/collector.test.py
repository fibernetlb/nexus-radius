#!/usr/bin/env python3
"""Synthetic collector tests. No NAS, application database or real credentials."""
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import ssl
import tempfile
import threading
import unittest
from unittest.mock import patch

HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('nexus_traffic_collector',HERE/'collector.py')
c=importlib.util.module_from_spec(spec);spec.loader.exec_module(c)
SECRET='SyntheticDedicatedAPIPassword!123'
CONFIG={'schema':1,'host':'192.0.2.20','port':8443,'tls_server_name':'localhost','certificate_sha256':hashlib.sha256(b'synthetic public certificate').hexdigest()}
CREDS={'username':'nexus-test-reader','password':SECRET,'port':8443,'revision':'synthetic-profile:1'}

def snapshot(sequence=1,ns=1_000_000_000,rx=9007199254740993,tx=9007199254741993,index=42,epoch='12345678-1234-1234-1234-123456789abc',age_ns=0):
 entries=[{'instance':number,'status':'ok','sample_ns':str(ns),'span_ns':'1000000','error_code':None,'sessions':[]} for number in range(1,39)]
 entries[12]['sessions']=[{'ifname':'ppp42','ifindex':index,'sid':'aabb00112233','username':'synthetic-user','ip':'100.64.1.2','rx_bytes':str(rx),'tx_bytes':str(tx)}]
 return {'schema':1,'epoch':epoch,'sequence':sequence,'enabled':True,'frame_age_ns':str(age_ns),'instances':entries}

def sources():
 rows=[{'instance':i,'target':'192.0.2.1','local_known':True,'local':[]} for i in range(1,39)]
 rows[0].update(target=None,local_known=False)
 rows[1].update(target='2001:db8::1')
 rows[12]['local']=[{'sid':'aabb00112233','username':'synthetic-user'}]
 return {'instances':rows}

def owner_sources():
 value=dict(sources(),schema=2)
 for item in value['instances']:item['radius']=[]
 value['instances'][0]['radius']=[{'sid':'route1','username':'subscriber','ip':'100.64.1.5','owner':'192.0.2.10'}]
 value['instances'][1]['radius']=[{'sid':'route1','username':'subscriber','ip':'2001:db8::5','owner':'2001:db8::10'}]
 return value

class Flag:
 def __init__(self,enabled=True):self.enabled=enabled;self.writes=[]
 def read(self):return self.enabled
 def write(self,value):self.enabled=value;self.writes.append(value)

class Remote:
 def __init__(self):self.enabled=True;self.value=snapshot();self.calls=[];self.error=None
 def request(self,method,path,credentials,body=None,diagnostic=False):
  self.calls.append((method,path,copy.deepcopy(body)))
  if self.error:raise c.CollectorError(self.error)
  if path.endswith('/settings'):self.enabled=body['enabled']
  if path.endswith('/status') or path.endswith('/settings'):return {'enabled':self.enabled,'interval_seconds':1,'health':{}}
  if path.endswith('/counters'):return copy.deepcopy(self.value)
  if path.endswith('/sources'):return sources()
  return {'at':'2035-01-01T00:00:00.000Z','reachable':True,'rtt_ms':1.2,'bytes':64,'ttl':64}
 def close(self):pass

class Tests(unittest.TestCase):
 def setUp(self):self.clock=100.0
 def cache(self):return c.CounterCache(lambda:self.clock,lambda:'2035-01-01T00:00:00.000Z')
 def collector(self):
  remote=Remote();value=c.Collector(CONFIG,Flag(),remote,lambda:self.clock);value.set_credentials(dict(CREDS));return value,remote

 def test_uint64_delta_direction_first_and_idle(self):
  cache=self.cache();cache.consume(snapshot());self.assertIsNone(cache.snapshot()[0]['items'][0]['download_bps'])
  self.clock+=1;cache.consume(snapshot(2,2_000_000_000,9007199254741093,9007199254742993));row=cache.snapshot()[0]['items'][0]
  self.assertEqual((row['upload_bps'],row['download_bps'],row['interval_seconds']),(800,8000,1))
  self.clock+=1;cache.consume(snapshot(3,3_000_000_000,9007199254741093,9007199254742993));self.assertEqual(cache.snapshot()[0]['items'][0]['download_bps'],0)

 def test_repeat_does_not_renew_freshness_exact_boundary(self):
  cache=self.cache();cache.consume(snapshot());self.clock+=1;cache.consume(snapshot(2,2_000_000_000));observed=cache.observed
  self.clock+=3;cache.consume(snapshot(2,2_000_000_000));self.assertEqual(cache.observed,observed)
  self.assertTrue(cache.snapshot()[1]);self.clock+=1;self.assertFalse(cache.snapshot()[1]);self.assertIsNone(cache.snapshot()[0]['items'][0]['upload_bps'])

 def test_source_age_and_full_round_trip_reduce_freshness_and_observed_time(self):
  cache=self.cache();cache.consume(snapshot(age_ns=2_000_000_000),0.5)
  self.assertEqual(cache.received,97.5);self.assertEqual(cache.observed,'2034-12-31T23:59:57.500Z')
  self.clock+=1.499;self.assertTrue(cache.snapshot()[1]);self.clock+=0.001;self.assertFalse(cache.snapshot()[1])
  before=(cache.received,cache.observed);cache.consume(snapshot(age_ns=3_000_000_000),0.5);self.assertEqual((cache.received,cache.observed),before)
  for age,rtt in ((3_000_000_000,1),(0,4)):
   with self.assertRaises(c.CollectorError):cache.consume(snapshot(2,age_ns=age),rtt)

 def test_frame_validation_or_lock_delay_does_not_renew_receipt_origin(self):
  cache=self.cache();original=c.frame
  def delayed(value):self.clock+=5;return original(value)
  with patch.object(c,'frame',side_effect=delayed):cache.consume(snapshot(age_ns=500_000_000),0.25)
  self.assertEqual(cache.received,99.25);self.assertEqual(cache.observed,'2034-12-31T23:59:59.250Z');self.assertFalse(cache.snapshot()[1])
  receipt=(self.clock,'2035-01-01T00:00:01.000Z');self.clock+=5;cache.consume(snapshot(2,2_000_000_000),0.5,receipt);self.assertEqual(cache.received,104.5);self.assertFalse(cache.snapshot()[1])

 def test_poll_round_trip_is_measured_for_counter_request_only(self):
  value,remote=self.collector();value.snapshot();original=remote.request
  def request(method,path,*args,**kwargs):
   self.clock+=1 if path.endswith('/status') else 0.25
   result=original(method,path,*args,**kwargs)
   if path.endswith('/counters'):result['frame_age_ns']='500000000'
   return result
  remote.request=request;value.poll_once();self.assertEqual(value.cache.received,100.5)
  self.clock=104.499;self.assertTrue(value.cache.snapshot()[1]);self.clock=104.5;self.assertFalse(value.cache.snapshot()[1])

 def test_local_clock_rollback_or_forward_jump_cannot_publish_future_or_old_measurements(self):
  wall=['2035-01-01T00:00:10.000Z'];cache=c.CounterCache(lambda:self.clock,lambda:wall[0]);cache.consume(snapshot());self.clock+=1;cache.consume(snapshot(2,2_000_000_000));self.assertTrue(cache.snapshot()[1])
  wall[0]='2035-01-01T00:00:09.999Z';self.assertFalse(cache.snapshot()[1]);self.assertIsNone(cache.snapshot()[0]['items'][0]['download_bps'])
  cache.consume(snapshot(2,2_000_000_000));self.assertFalse(cache.snapshot()[1])
  wall[0]='2035-01-01T00:00:14.000Z';self.assertFalse(cache.snapshot()[1])
  wall[0]='2035-01-01T00:00:15.000Z';self.clock+=1;cache.consume(snapshot(3,3_000_000_000));self.assertTrue(cache.snapshot()[1]);self.assertEqual(cache.observed,wall[0])

 def test_reset_reuse_epoch_and_long_interval_reset_baselines(self):
  cache=self.cache();cache.consume(snapshot());cache.consume(snapshot(2,2_000_000_000,1,2));self.assertIsNone(cache.items[0]['upload_bps'])
  cache.consume(snapshot(3,3_000_000_000,101,102,index=99));self.assertIsNone(cache.items[0]['upload_bps'])
  cache.consume(snapshot(4,8_000_000_000,201,202,index=99));self.assertIsNone(cache.items[0]['upload_bps'])
  cache.consume(snapshot(1,1_000_000_000,301,302,index=99,epoch='abcdef12-1234-1234-1234-123456789abc'));self.assertIsNone(cache.items[0]['upload_bps'])

 def test_failed_instance_cannot_preserve_old_baseline(self):
  cache=self.cache();cache.consume(snapshot());missing=snapshot(2,2_000_000_000);missing['instances'][12].update(status='unavailable',error_code='CLI_TIMEOUT',sessions=[]);cache.consume(missing)
  self.assertEqual(cache.items,[]);cache.consume(snapshot(3,3_000_000_000));self.assertIsNone(cache.items[0]['upload_bps'])

 def test_snapshot_includes_validated_address_and_fresh_instance_coverage(self):
  value,remote=self.collector()
  self.assertEqual(value.snapshot()['instances_ok'],0)
  value.poll_once();result=value.snapshot()
  self.assertEqual(result['instances_ok'],38);self.assertEqual(result['items'][0]['ip'],'100.64.1.2')
  remote.value=snapshot(2,2_000_000_000)
  remote.value['instances'][0].update(status='unavailable',error_code='CLI_TIMEOUT')
  value.poll_once();self.assertEqual(value.snapshot()['instances_ok'],37)
  self.clock+=4;self.assertEqual(value.snapshot()['instances_ok'],0)
  value.set_radius(False);self.assertEqual(value.snapshot()['instances_ok'],0)

 def test_source_inventory_requires_exact_ordered_servers_and_unique_local_proofs(self):
  result=sources();self.assertEqual(c.source_inventory(result),sources())
  # Two instances can issue the same local SID independently.
  result['instances'][8]['local']=copy.deepcopy(result['instances'][12]['local'])
  self.assertEqual(c.source_inventory(result),result)
  for field,bad in [('target','example.test'),('target','192.0.2.1:1812'),('target','fe80::1%ppp1'),('target',True),('target','0.0.0.0'),('target','ff02::1'),('local_known',False),('local_known',1),('instance',14),('password',SECRET),('local',None)]:
   result=sources();result['instances'][12][field]=bad
   with self.assertRaises(c.CollectorError):c.source_inventory(result)
  for field,bad in [('username','u\n'),('sid','bad|delimiter'),('sid',''),('password',SECRET)]:
   result=sources();result['instances'][12]['local'][0][field]=bad
   with self.assertRaises(c.CollectorError):c.source_inventory(result)
  result=sources();result['instances'][12]['local'].append({'sid':'aabb00112233','username':'other'})
  with self.assertRaises(c.CollectorError):c.source_inventory(result)
  for bad in [dict(sources(),secret=SECRET),{'instances':sources()['instances'][:-1]},{'instances':sources()['instances'][::-1]}]:
   with self.assertRaises(c.CollectorError):c.source_inventory(bad)
  total=sources();markers=[{'sid':str(i),'username':'synthetic'} for i in range(5000)]
  total['instances'][3]['local']=markers;total['instances'][8]['local']=markers
  with self.assertRaises(c.CollectorError):c.source_inventory(total)

 def test_schema_two_owners_pass_through_only_on_the_existing_sources_endpoint(self):
  value,remote=self.collector();value.poll_once()
  inventory=owner_sources()
  # Distinct PPPoE instances may reuse SIDs. A conflicting local marker
  # must reach the directory, which can compare both with the live session.
  inventory['instances'][1]['local']=[{'sid':'route1','username':'subscriber'}]
  original=copy.deepcopy(inventory)
  with patch.object(remote,'request',return_value=inventory) as request:
   self.assertEqual(value.sources(),original)
   request.assert_called_once_with('GET','/nexus-api/v1/sources',CREDS,diagnostic=True)
  self.assertIsNone(value.demand)
  value.snapshot();value.poll_once()
  counter=value.snapshot()['items'][0]
  self.assertNotIn('radius',counter)
  self.assertNotIn('owner',counter)

 def test_schema_two_rejects_missing_extra_mixed_or_malformed_source_fields(self):
  invalid=[dict(owner_sources(),schema=v) for v in [None,False,1,2.0,'2',3]]
  invalid.extend([dict(sources(),schema=2),dict(owner_sources(),extra=1),{'instances':owner_sources()['instances']}])
  for key in ['radius','local','target','instance','local_known']:
   data=owner_sources();data['instances'][-1].pop(key);invalid.append(data)
  for key in ['sid','username','ip','owner']:
   data=owner_sources();data['instances'][0]['radius'][0].pop(key);invalid.append(data)
  for key,bad in [('sid','a|b'),('sid',''),('sid','s'*129),('username',''),('username','a\n'),('username','é'*127),('username',None),('extra',1)]:
   data=owner_sources();data['instances'][0]['radius'][0][key]=bad;invalid.append(data)
  for bad in [None,False,[],{},'example.test','192.0.2.1:1812','fe80::1%eth0','2001:0db8::1','::','0.0.0.0','255.255.255.255','224.0.0.1','ff02::1','::ffff:c000:201']:
   for field in ['ip','owner']:
    data=owner_sources();data['instances'][0]['radius'][0][field]=bad;invalid.append(data)
  for bad in [None,False,{},[None]]:
   data=owner_sources();data['instances'][0]['radius']=bad;invalid.append(data)
  data=owner_sources();entries=data['instances'][0]['radius']
  entries.append(dict(entries[0],username='another',owner='192.0.2.11'));invalid.append(data)
  for i,item in enumerate(invalid):
   with self.subTest(case=i),self.assertRaises(c.CollectorError):c.source_inventory(item)

 def test_schema_two_combines_local_and_radius_limits_and_bounds_each_instance(self):
  data=owner_sources();rows=data['instances']
  route=rows[0]['radius'][0]
  rows[0]['radius']=[dict(route,sid=str(i)) for i in range(5000)]
  rows[1]['radius']=[];rows[12]['local']=[{'sid':str(i),'username':'synthetic'} for i in range(5000)]
  self.assertIs(c.source_inventory(data),data)
  rows[2]['radius']=[route]
  with self.assertRaises(c.CollectorError):c.source_inventory(data)
  rows[12]['local']=[];rows[0]['radius'].append(route)
  with self.assertRaises(c.CollectorError):c.source_inventory(data)

 def test_source_reads_require_current_enabled_monitoring_and_recent_contact(self):
  value,remote=self.collector()
  with self.assertRaises(c.CollectorError):value.sources()
  value.poll_once();value.set_radius(False)
  with self.assertRaises(c.CollectorError):value.sources()
  value.set_radius(True);remote.enabled=False;value.poll_once()
  with self.assertRaises(c.CollectorError):value.sources()
  remote.enabled=True;value.poll_once();self.clock+=15
  with self.assertRaises(c.CollectorError):value.sources()
  value.poll_once();value.clear_credentials()
  with self.assertRaises(c.CollectorError):value.sources()
  self.assertFalse(any(path.endswith('/sources') for _,path,_ in remote.calls))

 def test_source_reads_drop_late_results_on_rotation_disable_and_timeout(self):
  for mutation in (lambda v:v.set_credentials(dict(CREDS,revision='new')),lambda v:v.set_radius(False),lambda v:setattr(self,'clock',self.clock+c.SOURCES_TIMEOUT)):
   value,remote=self.collector();value.poll_once()
   def delayed(*args,**kwargs):mutation(value);return sources()
   with patch.object(remote,'request',side_effect=delayed):
    with self.assertRaises(c.CollectorError):value.sources()
   self.assertFalse(value.source_read.locked())

 def test_slow_source_read_does_not_block_counter_stream_and_cannot_overlap(self):
  value,remote=self.collector();value.poll_once();self.assertIsNone(value.demand)
  entered,release=threading.Event(),threading.Event();result=[];request=remote.request
  def isolated(method,path,*args,**kwargs):
   if path.endswith('/sources'):
    self.assertEqual(method,'GET');self.assertTrue(kwargs['diagnostic'])
    entered.set();release.wait(3)
   return request(method,path,*args,**kwargs)
  with patch.object(remote,'request',side_effect=isolated):
   thread=threading.Thread(target=lambda:result.append(value.sources()));thread.start()
   try:
    self.assertTrue(entered.wait(1));self.assertIsNone(value.demand)
    with self.assertRaises(c.CollectorError) as busy:value.sources()
    self.assertEqual(busy.exception.status,429)
    value.snapshot();value.poll_once();self.assertEqual(value.snapshot()['instances_ok'],38)
    self.assertTrue(thread.is_alive())
   finally:release.set();thread.join(3)
  self.assertEqual(result,[sources()])

 def test_sources_ipc_is_a_fixed_bodyless_get(self):
  value,remote=self.collector();value.poll_once()
  handler=object.__new__(c.Handler);handler.server=type('Server',(),{'collector':value})()
  replies=[];handler.reply=lambda status,body:replies.append((status,body))
  for method,path,body,expected in [('GET','/sources',b'',200),('GET','/sources?a=b',b'',404),('POST','/sources',b'{}',405),('GET','/sources',b'{}',400)]:
   handler.command,handler.path,handler.rfile=method,path,io.BytesIO(body)
   handler.headers={'Content-Length':str(len(body)),'Content-Type':'application/json'}
   handler.dispatch();self.assertEqual(replies[-1][0],expected)
  self.assertEqual(replies[0][1],{'data':sources()});self.assertNotIn(SECRET,json.dumps(replies))
  self.assertEqual([call for call in remote.calls if call[1].endswith('/sources')],[('GET','/nexus-api/v1/sources',None)])

 def test_strict_protocol_rejects_extra_fields_duplicates_bad_identity_and_counter(self):
  invalid=[]
  for field,value in [('password',SECRET),('schema',True),('sequence',-1),('epoch','not-an-epoch')]:item=snapshot();item[field]=value;invalid.append(item)
  for age in ('-1','01','4000000000',1,None):item=snapshot();item['frame_age_ns']=age;invalid.append(item)
  missing=snapshot();missing.pop('frame_age_ns');invalid.append(missing)
  for field,value in [('ifname','../../etc/passwd'),('ifindex',True),('sid','x|bad'),('username','bad\nname'),('rx_bytes','01'),('tx_bytes',str(2**64)),('ip','not-an-ip')]:item=snapshot();item['instances'][12]['sessions'][0][field]=value;invalid.append(item)
  duplicate=snapshot();duplicate['instances'][13]['sessions']=copy.deepcopy(duplicate['instances'][12]['sessions']);invalid.append(duplicate)
  for value in invalid:
   with self.assertRaises((c.CollectorError,UnicodeError)):c.frame(value)
  with self.assertRaises(c.CollectorError):c.decode(b'{"schema":1,"schema":1}')

 def test_credentials_only_ram_change_clear_and_dynamic_port(self):
  value,remote=self.collector();self.assertTrue(value.status()['has_credentials']);self.assertNotIn(SECRET,json.dumps(value.status()))
  alternate=dict(CREDS,port=9443,revision='profile:2');value.set_credentials(alternate);self.assertEqual(value.status()['port'],9443)
  with self.assertRaises(c.CollectorError):value.set_credentials(dict(alternate,port=False))
  self.assertFalse(value.status()['has_credentials']);value.set_credentials(CREDS)
  with self.assertRaises(c.CollectorError):value.set_credentials(dict(CREDS,host='attacker.test'))
  self.assertFalse(value.status()['has_credentials']);self.assertEqual(remote.calls,[])

 def test_idle_status_does_not_poll_counters_snapshot_demand_wakes(self):
  value,remote=self.collector();value.wake.clear();value.poll_once();self.assertEqual([path for _,path,_ in remote.calls],['/nexus-api/v1/status'])
  value.snapshot();self.assertTrue(value.wake.is_set());value.poll_once();self.assertTrue(any(path.endswith('/counters') for _,path,_ in remote.calls));self.assertEqual(value.status()['status'],'live');self.assertIsNone(value.snapshot()['items'][0]['download_bps'])
  remote.calls=[];self.clock+=4.01;value.poll_once();self.assertEqual([path for _,path,_ in remote.calls],['/nexus-api/v1/status']);self.assertEqual(value.snapshot()['items'],[])

 def test_unreachable_or_bad_auth_never_reports_stored_nas_enabled_as_current(self):
  value,remote=self.collector();value.snapshot();value.poll_once();self.assertTrue(value.status()['nas_enabled'])
  remote.error='authentication_failed';value.poll_once();self.assertIsNone(value.status()['nas_enabled']);self.assertFalse(value.status()['nas_reachable']);self.assertEqual(value.status()['status'],'authentication_failed');self.assertEqual(value.snapshot()['items'],[])

 def test_radius_disable_keeps_controls_and_nas_disable_is_independent(self):
  value,remote=self.collector();value.set_radius(False);value.poll_once();self.assertEqual(value.status()['status'],'disabled');self.assertTrue(value.status()['nas_enabled']);self.assertFalse(any(path.endswith('/counters') for _,path,_ in remote.calls))
  result=value.remote_operation('enabled',{'enabled':False});self.assertFalse(result['nas_enabled']);self.assertFalse(result['radius_enabled']);self.assertEqual(value.flag.writes,[False]);self.assertNotIn(SECRET,json.dumps(result))

 def test_cold_counter_not_ready_retains_authentic_nas_status(self):
  value,remote=self.collector();value.snapshot()
  original=remote.request
  def request(method,path,*args,**kwargs):
   if path.endswith('/counters'):raise c.CollectorError('counters_unavailable')
   return original(method,path,*args,**kwargs)
  remote.request=request;value.poll_once();self.assertTrue(value.status()['nas_reachable']);self.assertTrue(value.status()['nas_enabled']);self.assertEqual(value.snapshot()['items'],[])

 def test_diagnostics_fixed_identity_no_arbitrary_targets_or_capture_fields(self):
  value,remote=self.collector();result=value.remote_operation('ping',{'instance':13,'sid':'test-sid','username':'synthetic-user'});self.assertTrue(result['reachable']);self.assertNotIn('raw',result)
  for extra in [{'ip':'198.51.100.2'},{'interface':'eth0'},{'filter':'tcp'},{'command':'terminate'}]:
   with self.assertRaises(c.CollectorError):value.remote_operation('torch',{'instance':13,'sid':'test-sid','username':'synthetic-user',**extra})
  with self.assertRaises(c.CollectorError):c.diagnostic_result('ping',dict(result,password=SECRET))

 def test_tls_verification_and_pin_happen_before_authorization(self):
  class Context:check_hostname=False;verify_mode=None
  class Response:
   status=200
   def read(self,_):return b'{"enabled":true,"interval_seconds":1,"health":{}}'
   def getheader(self,*_):return 'application/json'
  class Connection:
   def __init__(self,*args,**kwargs):self.sock=None;self.requests=[]
   def connect(self):self.sock=type('Socket',(),{'getpeercert':lambda _self,**_:b'synthetic public certificate'})()
   def request(self,*args,**kwargs):self.requests.append((args,kwargs))
   def getresponse(self):return Response()
   def close(self):self.sock=None
  made=[]
  def connection(*args,**kwargs):item=Connection(*args,**kwargs);made.append(item);return item
  with patch.object(c.ssl,'create_default_context',return_value=Context()),patch.object(c,'NamedHTTPSConnection',side_effect=connection):
   client=c.NASHTTP(CONFIG);self.assertTrue(client.context.check_hostname);self.assertEqual(client.context.verify_mode,ssl.CERT_REQUIRED)
   client.request('GET','/nexus-api/v1/status',CREDS);self.assertTrue(made[0].requests[0][1]['headers']['Authorization'].startswith('Basic '))
   client.request('GET','/nexus-api/v1/sources',CREDS,diagnostic=True)
   self.assertEqual(len(made),2);self.assertIsNone(made[1].sock);self.assertIs(client.connection,made[0])
   self.assertTrue(made[1].requests[0][1]['headers']['Authorization'].startswith('Basic '))
   with patch.object(Response,'read',return_value=b'x'*(c.MAX_BYTES+1)):
    with self.assertRaises(c.CollectorError):client.request('GET','/nexus-api/v1/sources',CREDS,diagnostic=True)
   self.assertIsNotNone(made[0].sock)
   bad=c.NASHTTP(dict(CONFIG,certificate_sha256='0'*64))
   with self.assertRaises(c.CollectorError):bad.request('GET','/nexus-api/v1/status',CREDS)
   self.assertEqual(made[-1].requests,[])

 def test_tls_server_name_is_root_identity_not_tcp_destination(self):
  wrapped=[]
  class Context:
   def wrap_socket(self,sock,server_hostname):wrapped.append(server_hostname);return sock
  connection=c.NamedHTTPSConnection('192.0.2.20',8443,'localhost',context=ssl.create_default_context());connection._context=Context();connection._create_connection=lambda address,*_:(wrapped.append(address) or object());connection.connect()
  self.assertEqual(wrapped,[('192.0.2.20',8443),'localhost'])

 def test_diagnostic_connection_does_not_block_or_retime_shared_sampler(self):
  entered,release=threading.Event(),threading.Event();made=[];errors=[]
  class Context:check_hostname=False;verify_mode=None
  class Response:
   status=200
   def read(self,_):return b'{"enabled":true,"interval_seconds":1,"health":{}}'
   def getheader(self,*_):return 'application/json'
  class Connection:
   def __init__(self,*args,**kwargs):self.sock=None;self.timeout=kwargs['timeout'];self.path=None;self.closed=False;made.append(self)
   def connect(self):self.sock=type('Socket',(),{'getpeercert':lambda _self,**_:b'synthetic public certificate'})()
   def request(self,method,path,**kwargs):self.path=path
   def getresponse(self):
    if self.path.endswith('/torch'):entered.set();release.wait(2)
    return Response()
   def close(self):self.sock=None;self.closed=True
  with patch.object(c.ssl,'create_default_context',return_value=Context()),patch.object(c,'NamedHTTPSConnection',side_effect=Connection):
   client=c.NASHTTP(CONFIG)
   def probe():
    try:client.request('POST','/nexus-api/v1/torch',CREDS,{},diagnostic=True)
    except Exception as error:errors.append(type(error).__name__)
   thread=threading.Thread(target=probe);thread.start()
   try:
    self.assertTrue(entered.wait(1));client.request('GET','/nexus-api/v1/status',CREDS)
    self.assertEqual([item.timeout for item in made],[6,1.5]);self.assertFalse(made[1].closed)
   finally:release.set();thread.join(2)
   self.assertFalse(thread.is_alive());self.assertEqual(errors,[]);self.assertTrue(made[0].closed);self.assertIs(client.connection,made[1])

 @unittest.skipUnless(os.name=='posix','POSIX private-file and kernel peer checks run on Linux')
 def test_flag_persists_only_boolean_and_rejects_symlink_and_hardlink(self):
  with tempfile.TemporaryDirectory(prefix='nexus-collector-test-') as folder:
   parent=Path(folder);parent.chmod(0o700);path=parent/'state.json';flag=c.RadiusFlag(path);self.assertFalse(flag.read());flag.write(True);self.assertEqual(json.loads(path.read_text()),{'schema':1,'radius_enabled':True});self.assertEqual(path.stat().st_mode&0o777,0o600)
   other=parent/'other';os.link(path,other)
   with self.assertRaises(c.CollectorError):flag.read()
   other.unlink();path.unlink();path.symlink_to(other)
   with self.assertRaises((c.CollectorError,FileNotFoundError)):flag.write(False)

 @unittest.skipUnless(hasattr(socket,'SO_PEERCRED'),'SO_PEERCRED is required in production Linux')
 def test_peer_group_membership_does_not_replace_exact_app_uid(self):
  left,right=socket.socketpair(socket.AF_UNIX,socket.SOCK_STREAM)
  try:
   server=object.__new__(c.Server);server.app_uid=os.getuid();self.assertTrue(server.verify_request(left,None));server.app_uid=os.getuid()+1;self.assertFalse(server.verify_request(left,None))
  finally:left.close();right.close()


if __name__=='__main__':unittest.main(verbosity=1)
