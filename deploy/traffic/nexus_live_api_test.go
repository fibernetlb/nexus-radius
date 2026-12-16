package main

import (
 "bytes"
 "context"
 "crypto/tls"
 "encoding/hex"
 "encoding/json"
 "fmt"
 "net"
 "net/http"
 "net/http/httptest"
 "os"
 "strconv"
 "strings"
 "sync"
 "sync/atomic"
 "testing"
 "time"
)

func nexusTestCredentials()nexusCredentials{salt:=bytes.Repeat([]byte{7},32);return nexusCredentials{Schema:1,Username:"nexus-synthetic",Salt:hex.EncodeToString(salt),PasswordHash:hex.EncodeToString(nexusPasswordHash("SyntheticDedicatedPassword!123",salt,100000)),Iterations:100000,AllowedSource:"192.0.2.18",Enabled:true,DashboardUnit:"isp-dashboard.service"}}
func nexusTestTable(port int)string{return strings.ReplaceAll(nexusColumns,","," | ")+"\n----------------\n"+fmt.Sprintf("ppp%d | synthetic-user | sid%d | 100.64.1.2 | active | 9007199254740993 | 9007199254741993\n",port,port)}
func nexusTestAPI()(*nexusLiveAPI,*bool){enabled:=true;api:=newNexusLiveAPI(func(_ context.Context,port int,command string)(string,error){return nexusTestTable(port),nil},nil);api.enabled=func()(bool,error){return enabled,nil};cfg:=nexusTestCredentials();api.credentials=func()(nexusCredentials,error){return cfg,nil};api.interfaces=func()([]net.Interface,error){rows:=[]net.Interface{};for port:=2001;port<=2038;port++{rows=append(rows,net.Interface{Name:fmt.Sprintf("ppp%d",port),Index:port})};return rows,nil};api.demandAt=api.now();return api,&enabled}
func nexusTestRequest(method,path,body string)*http.Request{r:=httptest.NewRequest(method,path,strings.NewReader(body));r.RemoteAddr="192.0.2.18:12345";r.TLS=&tls.ConnectionState{};r.SetBasicAuth("nexus-synthetic","SyntheticDedicatedPassword!123");if body!=""{r.Header.Set("Content-Type","application/json")};return r}

func TestNexusPasswordHashAndCredentialPreservation(t *testing.T){
 got:=hex.EncodeToString(nexusPasswordHash("password",[]byte("salt"),1));if got!="120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"{t.Fatal("PBKDF2-SHA256 vector mismatch")};old:=nexusTestCredentials();next,e:=nexusReplaceCredentials(old,"nexus-new","");if e!=nil||next.PasswordHash!=old.PasswordHash||next.Salt!=old.Salt||next.AllowedSource!=old.AllowedSource||next.DashboardUnit!=old.DashboardUnit||next.Enabled!=old.Enabled{t.Fatal("Blank-password update changed protected fields")};next,e=nexusReplaceCredentials(old,"nexus-new","SyntheticReplacementPassword!123");raw,_:=json.Marshal(next);if e!=nil||next.PasswordHash==old.PasswordHash||bytes.Contains(raw,[]byte("SyntheticReplacementPassword!123")){t.Fatal("Credential replacement must retain only a salted hash")}
}
func TestNexusNamespaceTLSBasicAndSourceIsolation(t *testing.T){
 api,_:=nexusTestAPI();legacyCalls:=0;legacy:=http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){legacyCalls++;user,password,_:=r.BasicAuth();if user!="legacy-admin"||password!="SyntheticLegacyPassword!123"{w.WriteHeader(401);return};w.WriteHeader(204)});handler:=api.wrap(legacy)
 valid:=httptest.NewRecorder();handler.ServeHTTP(valid,nexusTestRequest("GET",nexusNamespace+"/status",""));if valid.Code!=200||legacyCalls!=0{t.Fatal("Dedicated namespace did not isolate authentication")}
 denied:=[]*http.Request{nexusTestRequest("GET",nexusNamespace+"/status","") ,nexusTestRequest("GET",nexusNamespace+"/status","") ,nexusTestRequest("GET",nexusNamespace+"/status","")};denied[0].TLS=nil;denied[1].RemoteAddr="192.0.2.19:12345";denied[1].Header.Set("X-Forwarded-For","192.0.2.18");denied[2].SetBasicAuth("legacy-admin","SyntheticLegacyPassword!123")
 for _,request:=range denied{out:=httptest.NewRecorder();handler.ServeHTTP(out,request);if out.Code!=401{t.Fatal("TLS/source/dedicated-account rejection failed")}}
 out:=httptest.NewRecorder();handler.ServeHTTP(out,nexusTestRequest("GET","/api/config",""));if out.Code!=401||legacyCalls!=1{t.Fatal("Dedicated credentials gained a legacy route")}
 out=httptest.NewRecorder();handler.ServeHTTP(out,nexusTestRequest("POST",nexusNamespace+"/disconnect",`{}`));if out.Code!=404{t.Fatal("An unsupported API action was exposed")}
}
func TestNexusStrictJSONAndMetadataOnlyParser(t *testing.T){
 for _,raw:=range []string{`{"enabled":true,"enabled":false}`,`{"enabled":true,"path":"/etc/passwd"}`,`[]`,`{"enabled":true} {}`}{var value struct{Enabled *bool `json:"enabled"`};if nexusDecode([]byte(raw),[]string{"enabled"},&value)==nil{t.Fatal("Invalid object accepted")}}
 rows,e:=nexusParseCounters("accel-ppp\n"+nexusTestTable(2013)+"accel-ppp#\n",map[string]int{"ppp2013":77});if e!=nil||len(rows)!=1||rows[0].RX!="9007199254740993"||rows[0].IfIndex!=77{t.Fatal("Raw uint64 identity parsing failed")}
 for _,raw:=range []string{strings.ReplaceAll(nexusTestTable(2013),"ppp2013","../../etc/passwd"),strings.ReplaceAll(nexusTestTable(2013),"9007199254740993","18446744073709551616"),nexusTestTable(2013)+strings.Split(nexusTestTable(2013),"\n")[2]+"\n"}{if _,e:=nexusParseCounters(raw,map[string]int{"ppp2013":77});e==nil{t.Fatal("Malformed or duplicate identity accepted")}}
}
func TestNexusCounterDemandAndToggleCannotReuseOldFrame(t *testing.T){
 api,enabled:=nexusTestAPI();api.demandAt=time.Time{};var reads atomic.Int32;read:=api.read;api.read=func(ctx context.Context,port int,command string)(string,error){reads.Add(1);return read(ctx,port,command)};api.collect();if reads.Load()!=0{t.Fatal("An idle API sampled counters")};out:=httptest.NewRecorder();api.remote(out,nexusTestRequest("GET",nexusNamespace+"/status",""));api.collect();if reads.Load()!=0{t.Fatal("Status kept the counter lease hot")}
 out=httptest.NewRecorder();api.remote(out,nexusTestRequest("GET",nexusNamespace+"/counters",""));if out.Code!=503{t.Fatal("Cold counters should be explicitly unavailable")};api.collect();if reads.Load()!=38||api.frame.Sequence!=1{t.Fatal("First demand did not collect one shared batch")};old:=api.frame.Epoch
 *enabled=false;api.collect();if api.frame.Enabled||!api.at.IsZero(){t.Fatal("Disable retained measurement freshness")};*enabled=true;out=httptest.NewRecorder();api.remote(out,nexusTestRequest("GET",nexusNamespace+"/counters",""));if out.Code!=503{t.Fatal("Reenable reused the old cached frame")};api.collect();if api.frame.Epoch==old||api.frame.Sequence!=1{t.Fatal("Reenable did not reset the source generation")}
 api.demandAt=api.now().Add(-4*time.Second);before:=reads.Load();api.collect();if reads.Load()!=before{t.Fatal("Expired demand kept reading 38 CLIs")}
}
func TestNexusBatchConcurrencyAndQueueExcludedFromCaptureClock(t *testing.T){
 api,_:=nexusTestAPI();var clock atomic.Int64;clock.Store(int64(time.Second));api.start=time.Unix(0,0);var nowCalls atomic.Int32;api.now=func()time.Time{nowCalls.Add(1);return time.Unix(0,clock.Load())};api.demandAt=api.now();var active,peak,calls atomic.Int32;gate:=make(chan struct{});first:=map[int]bool{};var mu sync.Mutex
 api.read=func(ctx context.Context,port int,command string)(string,error){if port<2001||port>2038||command!="show sessions "+nexusColumns{t.Error("Nonfixed CLI command")};n:=active.Add(1);defer active.Add(-1);for{old:=peak.Load();if n<=old||peak.CompareAndSwap(old,n){break}};number:=calls.Add(1);if number<=4{mu.Lock();first[port]=true;mu.Unlock();select{case<-gate:case<-ctx.Done():return "",ctx.Err()}};return nexusTestTable(port),nil}
 done:=make(chan struct{});go func(){api.collect();close(done)}();deadline:=time.After(500*time.Millisecond);for calls.Load()<4||nowCalls.Load()<39{select{case<-deadline:t.Fatal("Synthetic batch failed to queue");default:time.Sleep(time.Millisecond)}};clock.Store(int64(time.Second+100*time.Millisecond));close(gate);select{case<-done:case<-time.After(time.Second):t.Fatal("Synthetic batch did not finish")};if peak.Load()!=4||calls.Load()!=38{t.Fatal("CLI concurrency or batch bound changed")}
 for _,item:=range api.frame.Instances{mu.Lock();early:=first[item.Instance+2000];mu.Unlock();span,_:=strconv.ParseInt(item.SpanNS,10,64);if !early&&span!=0{t.Fatal("Capture duration included time waiting for a worker slot")}}
}
func TestNexusFrameAgeUsesOldestSampleStartAndExactExpiry(t *testing.T){
 frame:=nexusFrame{Schema:1,Enabled:true,FrameAgeNS:"0",Instances:make([]nexusInstance,38)};for i:=range frame.Instances{frame.Instances[i]=nexusInstance{Instance:i+1,SampleNS:"3000000000",SpanNS:"0",Sessions:[]nexusCounter{}}};frame.Instances[12].SampleNS="2000000000";frame.Instances[12].SpanNS="2000000000"
 value,ok:=nexusFrameWithAge(frame,4*time.Second);if !ok||value.FrameAgeNS!="3000000000"{t.Fatal("Frame age did not include oldest capture start and span")};if _,ok=nexusFrameWithAge(frame,5*time.Second);ok{t.Fatal("Exactly four-second-old measurements remained available")};if _,ok=nexusFrameWithAge(frame,2*time.Second);ok{t.Fatal("A future source sample was accepted")}
 api,_:=nexusTestAPI();api.start=time.Unix(0,0);now:=api.start.Add(5*time.Second-time.Nanosecond);api.now=func()time.Time{return now};api.frame=frame;api.at=now;out:=httptest.NewRecorder();api.remote(out,nexusTestRequest("GET",nexusNamespace+"/counters",""));var dto nexusFrame;if out.Code!=200||json.Unmarshal(out.Body.Bytes(),&dto)!=nil||dto.FrameAgeNS!="3999999999"{t.Fatal("Counter response omitted or understated source frame age")};now=now.Add(time.Nanosecond);api.at=now;out=httptest.NewRecorder();api.remote(out,nexusTestRequest("GET",nexusNamespace+"/counters",""));if out.Code!=503{t.Fatal("Fresh cache receipt hid old measurement age")}
}
func TestNexusUnavailableInstanceGetsCurrentTimingEveryBatch(t *testing.T){
 api,_:=nexusTestAPI();api.start=time.Unix(0,0);now:=api.start.Add(10*time.Second);api.now=func()time.Time{return now};api.read=func(_ context.Context,port int,_ string)(string,error){if port==2001{return "",context.DeadlineExceeded};return nexusTestTable(port),nil}
 previous:="";for step:=0;step<6;step++{api.demandAt=now;api.collect();failed:=api.frame.Instances[0];if failed.Status!="unavailable"||failed.SampleNS==""||failed.SpanNS==""||failed.SampleNS==previous{t.Fatal("Unavailable instance retained old or missing sample timing")};previous=failed.SampleNS;out:=httptest.NewRecorder();api.remote(out,nexusTestRequest("GET",nexusNamespace+"/counters",""));if out.Code!=200{t.Fatal("An unavailable instance poisoned later healthy batches")};var dto nexusFrame;if json.Unmarshal(out.Body.Bytes(),&dto)!=nil||dto.FrameAgeNS!="0"{t.Fatal("Unavailable instance made current batches look stale")};now=now.Add(time.Second)}
}
func TestNexusBrowserCSRFAndPrivateCredentialProxy(t *testing.T){
 api,_:=nexusTestAPI();calls:=0;api.agent=func(_ context.Context,path string,raw []byte)(int,[]byte,error){calls++;if path!="/api/nexus-live-traffic/credentials"{t.Fatal("Unexpected agent route")};return 200,[]byte(`{"saved":true}`),nil};mux:=http.NewServeMux();api.browserRoutes(mux,"synthetic-csrf")
 request:=nexusTestRequest("PATCH","/api/nexus-live-traffic",`{"api_username":"nexus-new","api_password":""}`);out:=httptest.NewRecorder();mux.ServeHTTP(out,request);if out.Code!=403||calls!=0{t.Fatal("Credential mutation escaped CSRF")};request=nexusTestRequest("PATCH","/api/nexus-live-traffic",`{"api_username":"nexus-new","api_password":""}`);request.Header.Set("X-CSRF-Token","synthetic-csrf");out=httptest.NewRecorder();mux.ServeHTTP(out,request);if out.Code!=200||calls!=1||strings.Contains(out.Body.String(),"password_hash")||strings.Contains(out.Body.String(),"SyntheticDedicatedPassword"){t.Fatal("Browser projection or credential proxy failed")}
}
func nexusTestProcess(pid,uid int)map[string][]byte{base:=fmt.Sprintf("/proc/%d/",pid);return map[string][]byte{base+"stat":[]byte(fmt.Sprintf("%d (isp-dashboard) S ",pid)+strings.Repeat("0 ",18)+"777\n"),base+"cgroup":[]byte("0::/system.slice/isp-dashboard.service\n"),base+"cmdline":[]byte("/opt/isp-dashboard/isp-dashboard\x00"),base+"status":[]byte(fmt.Sprintf("Uid:\t%d\t%d\t%d\t%d\n",uid,uid,uid,uid))}}
func TestNexusServicePeerBindsDynamicPIDUnitAndGeneration(t *testing.T){
 peer:=nexusPeerIdentity{UID:65174,PID:1234};files:=nexusTestProcess(peer.PID,peer.UID);read:=func(path string)([]byte,error){raw,ok:=files[path];if !ok{return nil,os.ErrNotExist};return raw,nil};link:=func(string)(string,error){return "/opt/isp-dashboard/isp-dashboard",nil};unit:=func()(nexusUnitIdentity,error){return nexusUnitIdentity{1234,9000},nil}
 if !nexusServicePeer(peer,unit,read,link){t.Fatal("Current dynamic service rejected")};deniedLink:=func(string)(string,error){return "",os.ErrPermission};if !nexusServicePeer(peer,unit,read,deniedLink){t.Fatal("Root-controlled systemd binding should not need ptrace capability")}
 for _,bad:=range []nexusPeerIdentity{{UID:65174,PID:1235},{UID:65175,PID:1234}}{if nexusServicePeer(bad,unit,read,link){t.Fatal("Wrong PID or UID accepted")}}
 original:=files["/proc/1234/cgroup"];files["/proc/1234/cgroup"]=[]byte("0::/system.slice/another.service\n");if nexusServicePeer(peer,unit,read,link){t.Fatal("Another cgroup accepted")};files["/proc/1234/cgroup"]=original
 n:=0;changed:=func()(nexusUnitIdentity,error){n++;return nexusUnitIdentity{1234,uint64(9000+n)},nil};if nexusServicePeer(peer,changed,read,link){t.Fatal("Changing service generation accepted")}
}
func TestNexusAgentOnlyFixedActionsAndCredentialFields(t *testing.T){
 cfg:=nexusTestCredentials();agent:=newNexusAgent(nil,nil,nil);agent.credentials=func()(nexusCredentials,error){return cfg,nil};agent.peerAllowed=func(peer nexusPeerIdentity)bool{return peer.UID==65174};writes:=0;agent.save=func(next nexusCredentials)error{writes++;cfg=next;return nil}
 call:=func(path,body string,uid int)*httptest.ResponseRecorder{r:=nexusTestRequest("POST",path,body);r=r.WithContext(context.WithValue(r.Context(),nexusPeerKey{},nexusPeerIdentity{uid,1234}));out:=httptest.NewRecorder();agent.ServeHTTP(out,r);return out}
 if call("/api/nexus-live-traffic/settings",`{"enabled":false}`,123).Code!=403||writes!=0{t.Fatal("Peer rejection failed")};if call("/api/nexus-live-traffic/settings",`{"enabled":false}`,65174).Code!=200||cfg.Enabled{t.Fatal("Telemetry-only flag save failed")}
 before:=cfg;if call("/api/nexus-live-traffic/credentials",`{"api_username":"nexus-new","allowed_source":"attacker"}`,65174).Code!=400||cfg!=before{t.Fatal("Credential route changed protected fields")};if call("/api/nexus-live-traffic/credentials",`{"api_username":"nexus-new","api_password":""}`,65174).Code!=200||cfg.PasswordHash!=before.PasswordHash{t.Fatal("Blank password did not preserve hash")}
 for _,path:=range []string{"/api/subscriber/action","/api/config/apply","/api/nexus-live-traffic/disconnect"}{if call(path,`{}`,65174).Code!=404{t.Fatal("A legacy/configuration action was exposed")}}
}
func TestNexusDiagnosticProjectionAndSessionChanges(t *testing.T){
 ping,e:=nexusPingView(map[string]any{"reachable":true,"rtt_ms":1.2,"bytes":64,"ttl":64,"raw":"Synthetic private output"});raw,_:=json.Marshal(ping);if e!=nil||strings.Contains(string(raw),"Synthetic")||!strings.Contains(string(raw),".000Z")&&len(ping["at"].(string))!=24{t.Fatal("Ping metadata projection failed")}
 torch,e:=nexusTorchView(map[string]any{"packets":2,"sample_seconds":1.0,"flows":[]any{map[string]any{"source":"100.64.1.2","destination":"198.51.100.2","protocol":"TCP","src_port":1200,"dst_port":443,"packets":1,"mbps":1.5},map[string]any{"source":"198.51.100.2","destination":"100.64.1.2","protocol":"TCP","src_port":443,"dst_port":1200,"packets":1,"mbps":2.5},map[string]any{"source":"198.51.100.3","destination":"198.51.100.4","protocol":"TCP","packets":1,"mbps":99}}},"100.64.1.2");if e!=nil{t.Fatal("Torch projection failed")};flows:=torch["flows"].([]map[string]any);if len(flows)!=2||flows[0]["upload_bps"]!=1500000.0||flows[1]["download_bps"]!=2500000.0{t.Fatal("Torch direction or scoped filtering failed")}
 agent:=newNexusAgent(func(_ context.Context,port int,_ string)(string,error){return nexusTestTable(port),nil},func(context.Context,string,string)(map[string]any,error){return map[string]any{"reachable":false},nil},nil);agent.credentials=func()(nexusCredentials,error){return nexusTestCredentials(),nil};agent.peerAllowed=func(nexusPeerIdentity)bool{return true};agent.interfaces=func()([]net.Interface,error){return []net.Interface{{Name:"ppp2013",Index:13}},nil};r:=nexusTestRequest("POST","/api/nexus-live-traffic/ping",`{"instance":13,"sid":"sid2013","username":"wrong-user"}`);r=r.WithContext(context.WithValue(r.Context(),nexusPeerKey{},nexusPeerIdentity{65174,1234}));out:=httptest.NewRecorder();agent.ServeHTTP(out,r);if out.Code!=409{t.Fatal("Wrong username bypassed actual session identity")}
}
