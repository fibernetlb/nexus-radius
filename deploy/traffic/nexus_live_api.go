package main

// This file is copied into the reviewed isp-dashboard source tree. It adds no
// init function, package installation, PPP configuration, or legacy API grants.
import (
 "bytes"
 "context"
 "crypto/hmac"
 "crypto/rand"
 "crypto/sha256"
 "crypto/subtle"
 "encoding/hex"
 "encoding/json"
 "errors"
 "io"
 "mime"
 "net"
 "net/http"
 "net/netip"
 "os"
 "path/filepath"
 "regexp"
 "strconv"
 "strings"
 "sync"
 "syscall"
 "time"
 "unicode"
 "unicode/utf8"
)

const nexusCredentialPath = "/var/lib/isp-nexus-api/config.json"
const nexusAgentSocket = "/run/isp-nexus-api/agent.sock"
const nexusNamespace = "/nexus-api/v1"
const nexusColumns = "ifname,username,sid,ip,state,rx-bytes-raw,tx-bytes-raw"
const nexusMaxRows = 10000
const nexusMaxFrame = 4 << 20

type nexusCredentials struct {
 Schema int `json:"schema"`
 Username string `json:"username"`
 Salt string `json:"salt"`
 PasswordHash string `json:"password_hash"`
 Iterations int `json:"iterations"`
 AllowedSource string `json:"allowed_source"`
 Enabled bool `json:"enabled"`
 DashboardUnit string `json:"dashboard_unit"`
}
type nexusIdentity struct { Instance int `json:"instance"`; SID string `json:"sid"`; Username string `json:"username"` }
type nexusCounter struct {
 IfName string `json:"ifname"`; IfIndex int `json:"ifindex"`; SID string `json:"sid"`; Username string `json:"username"`
 IP string `json:"ip"`; RX string `json:"rx_bytes"`; TX string `json:"tx_bytes"`
}
type nexusInstance struct {
 Instance int `json:"instance"`; Status string `json:"status"`; SampleNS string `json:"sample_ns"`; SpanNS string `json:"span_ns"`
 ErrorCode *string `json:"error_code"`; Sessions []nexusCounter `json:"sessions"`
}
type nexusFrame struct { Schema int `json:"schema"`; Epoch string `json:"epoch"`; Sequence uint64 `json:"sequence"`; Enabled bool `json:"enabled"`; FrameAgeNS string `json:"frame_age_ns"`; Instances []nexusInstance `json:"instances"` }
type nexusSessionRead func(context.Context, int, string) (string, error)
type nexusAgentRequest func(context.Context, string, []byte) (int, []byte, error)
type nexusAuthCache struct { Config [32]byte; Candidate [32]byte; Expires time.Time; Valid bool }
type nexusLiveAPI struct {
 mu sync.RWMutex
 read nexusSessionRead
 agent nexusAgentRequest
 credentials func() (nexusCredentials,error)
 enabled func() (bool,error)
 setEnabled func(bool) error
 interfaces func() ([]net.Interface,error)
 now func() time.Time
 start time.Time
 epoch string
 frame nexusFrame
 at time.Time
 demandAt time.Time
 nonce []byte
 authMu sync.Mutex
 authCache nexusAuthCache
 nextAuth time.Time
 actionSlots chan struct{}
}

func nexusError(code string) error { return errors.New(code) }
func nexusJSON(w http.ResponseWriter,status int,value any) { w.Header().Set("Content-Type","application/json");w.Header().Set("Cache-Control","no-store");w.Header().Set("X-Content-Type-Options","nosniff");w.WriteHeader(status);_ = json.NewEncoder(w).Encode(value) }
func nexusFail(w http.ResponseWriter,status int,code string) { nexusJSON(w,status,map[string]string{"error":code}) }
func nexusPlainUsername(value string) bool { if value==""||len(value)>253||!utf8.ValidString(value){return false};for _,r:=range value{if unicode.IsControl(r){return false}};return true }
var nexusInterfaceName=regexp.MustCompile(`^ppp[0-9]{1,12}$`)
var nexusSID=regexp.MustCompile(`^[!-~]{1,128}$`)
var nexusUsername=regexp.MustCompile(`^[A-Za-z0-9._@-]{1,64}$`)
func nexusValidIdentity(value nexusIdentity) bool { return value.Instance>=1&&value.Instance<=38&&nexusSID.MatchString(value.SID)&&!strings.Contains(value.SID,"|")&&nexusPlainUsername(value.Username) }

func nexusPrivateRead(path string,owner uint32,mode os.FileMode,maximum int64)([]byte,os.FileInfo,error){
 before,e:=os.Lstat(path);if e!=nil{return nil,nil,nexusError("configuration_unavailable")};st,ok:=before.Sys().(*syscall.Stat_t)
 if !ok||!before.Mode().IsRegular()||before.Mode().Perm()!=mode||st.Uid!=owner||st.Nlink!=1||before.Size()>maximum{return nil,nil,nexusError("configuration_unavailable")}
 fd,e:=syscall.Open(path,syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK,0);if e!=nil{return nil,nil,nexusError("configuration_unavailable")};f:=os.NewFile(uintptr(fd),path);defer f.Close();after,e:=f.Stat()
 if e!=nil||!os.SameFile(before,after){return nil,nil,nexusError("configuration_unavailable")};raw,e:=io.ReadAll(io.LimitReader(f,maximum+1));if e!=nil||int64(len(raw))>maximum{return nil,nil,nexusError("configuration_unavailable")};return raw,before,nil
}
func nexusDecode(raw []byte,allowed []string,destination any) error {
 if len(raw)>4096{return nexusError("invalid_request")};dec:=json.NewDecoder(bytes.NewReader(raw));token,e:=dec.Token();if e!=nil||token!=json.Delim('{'){return nexusError("invalid_request")};seen:=map[string]bool{};keys:=map[string]bool{};for _,key:=range allowed{keys[key]=true}
 for dec.More(){token,e=dec.Token();key,ok:=token.(string);if e!=nil||!ok||!keys[key]||seen[key]{return nexusError("invalid_request")};seen[key]=true;var value json.RawMessage;if dec.Decode(&value)!=nil{return nexusError("invalid_request")}}
 if token,e=dec.Token();e!=nil||token!=json.Delim('}'){return nexusError("invalid_request")};var extra any;if dec.Decode(&extra)!=io.EOF{return nexusError("invalid_request")};if json.Unmarshal(raw,destination)!=nil{return nexusError("invalid_request")};return nil
}
func nexusLoadCredentials()(nexusCredentials,error){
 var result nexusCredentials;raw,_,e:=nexusPrivateRead(nexusCredentialPath,0,0640,4096);if e!=nil{return result,e}
 e=nexusDecode(raw,[]string{"schema","username","salt","password_hash","iterations","allowed_source","enabled","dashboard_unit"},&result)
 salt,a:=hex.DecodeString(result.Salt);hash,b:=hex.DecodeString(result.PasswordHash);source,c:=netip.ParseAddr(result.AllowedSource)
 if e!=nil||result.Schema!=1||!nexusUsername.MatchString(result.Username)||a!=nil||b!=nil||len(salt)!=32||len(hash)!=32||result.Iterations<100000||result.Iterations>500000||c!=nil||source.IsUnspecified()||source.IsMulticast()||source.Unmap().String()!=result.AllowedSource||result.DashboardUnit!="isp-dashboard.service"{return nexusCredentials{},nexusError("configuration_unavailable")};return result,nil
}
func nexusLoadEnabled()(bool,error){cfg,e:=nexusLoadCredentials();return cfg.Enabled,e}
func nexusAtomicWrite(path string,raw []byte,owner uint32,mode os.FileMode)error{
 _,before,e:=nexusPrivateRead(path,owner,mode,4096);if e!=nil{return e};parent,e:=os.Lstat(filepath.Dir(path));if e!=nil||!parent.IsDir()||parent.Mode()&os.ModeSymlink!=0||parent.Mode().Perm()&0022!=0{return nexusError("configuration_unavailable")}
 f,e:=os.CreateTemp(filepath.Dir(path),".nexus-live-");if e!=nil{return nexusError("configuration_unavailable")};name:=f.Name();defer os.Remove(name)
 st:=before.Sys().(*syscall.Stat_t);if f.Chmod(mode)!=nil||f.Chown(int(owner),int(st.Gid))!=nil{f.Close();return nexusError("configuration_unavailable")}
 if _,e=f.Write(raw);e==nil{e=f.Sync()};if closeError:=f.Close();e==nil{e=closeError};if e!=nil{return nexusError("configuration_unavailable")};if _,_,e=nexusPrivateRead(path,owner,mode,4096);e!=nil{return e};if os.Rename(name,path)!=nil{return nexusError("configuration_unavailable")};dir,e:=os.Open(filepath.Dir(path));if e!=nil{return nexusError("configuration_unavailable")};defer dir.Close();if dir.Sync()!=nil{return nexusError("configuration_unavailable")};return nil
}
func nexusPasswordHash(password string,salt []byte,iterations int)[]byte{
 mac:=hmac.New(sha256.New,[]byte(password));mac.Write(salt);mac.Write([]byte{0,0,0,1});u:=mac.Sum(nil);out:=append([]byte(nil),u...)
 for i:=1;i<iterations;i++{mac.Reset();mac.Write(u);u=mac.Sum(u[:0]);for j:=range out{out[j]^=u[j]}};return out
}
func newNexusLiveAPI(read nexusSessionRead,agent nexusAgentRequest)*nexusLiveAPI{
 nonce:=make([]byte,32);if _,e:=rand.Read(nonce);e!=nil{panic("nexus_live_random_unavailable")};id:=hex.EncodeToString(nonce[:16]);epoch:=id[:8]+"-"+id[8:12]+"-"+id[12:16]+"-"+id[16:20]+"-"+id[20:]
 api:=&nexusLiveAPI{read:read,agent:agent,credentials:nexusLoadCredentials,enabled:nexusLoadEnabled,interfaces:net.Interfaces,now:time.Now,start:time.Now(),epoch:epoch,nonce:nonce,actionSlots:make(chan struct{},1),frame:nexusFrame{Schema:1,Epoch:epoch,FrameAgeNS:"0",Instances:[]nexusInstance{}}}
 api.setEnabled=func(enabled bool)error{if api.agent==nil{return nexusError("configuration_unavailable")};raw,_:=json.Marshal(map[string]bool{"enabled":enabled});ctx,cancel:=context.WithTimeout(context.Background(),2*time.Second);defer cancel();status,_,e:=api.agent(ctx,"/api/nexus-live-traffic/settings",raw);if e!=nil||status!=200{return nexusError("configuration_unavailable")};api.resetFrame(enabled);return nil};return api
}
func(a *nexusLiveAPI)authorized(r *http.Request)bool{
 if r.TLS==nil||len(r.Header.Get("Authorization"))>1024{return false};host,_,e:=net.SplitHostPort(r.RemoteAddr);source,e2:=netip.ParseAddr(host);cfg,e3:=a.credentials();if e!=nil||e2!=nil||e3!=nil||source.Unmap().String()!=cfg.AllowedSource||cfg.Username==os.Getenv("DASHBOARD_USER"){return false}
 username,password,ok:=r.BasicAuth();if !ok||username!=cfg.Username||len(password)<16||len(password)>256{return false};raw,_:=json.Marshal(cfg);config:=sha256.Sum256(raw);mac:=hmac.New(sha256.New,a.nonce);mac.Write([]byte(username+"\x00"+password));var candidate [32]byte;copy(candidate[:],mac.Sum(nil))
 a.authMu.Lock();defer a.authMu.Unlock();cached:=a.authCache;if cached.Config==config&&cached.Candidate==candidate&&a.now().Before(cached.Expires){return cached.Valid}
 if a.now().Before(a.nextAuth){return false};a.nextAuth=a.now().Add(time.Second);salt,_:=hex.DecodeString(cfg.Salt);expected,_:=hex.DecodeString(cfg.PasswordHash);valid:=subtle.ConstantTimeCompare(nexusPasswordHash(password,salt,cfg.Iterations),expected)==1;a.authCache=nexusAuthCache{config,candidate,a.now().Add(10*time.Second),valid};return valid
}
func(a *nexusLiveAPI)wrap(legacy http.Handler)http.Handler{return http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){if r.URL.Path!=nexusNamespace&&!strings.HasPrefix(r.URL.Path,nexusNamespace+"/"){legacy.ServeHTTP(w,r);return};if !a.authorized(r){nexusFail(w,401,"authentication_required");return};a.remote(w,r)})}
func nexusBody(w http.ResponseWriter,r *http.Request,allowed []string,destination any)error{ct,_,e:=mime.ParseMediaType(r.Header.Get("Content-Type"));if e!=nil||ct!="application/json"||len(r.TransferEncoding)>0{return nexusError("invalid_request")};raw,e:=io.ReadAll(http.MaxBytesReader(w,r.Body,4096));if e!=nil{return nexusError("invalid_request")};return nexusDecode(raw,allowed,destination)}
func(a *nexusLiveAPI)status()map[string]any{enabled,e:=a.enabled();a.mu.RLock();at,frame,demand:=a.at,a.frame,a.demandAt;a.mu.RUnlock();state:="disabled";ok,failed:=0,0;for _,row:=range frame.Instances{if row.Status=="ok"{ok++}else{failed++}};if e!=nil{state="configuration_error"}else if enabled{state="idle";if !demand.IsZero()&&a.now().Sub(demand)<4*time.Second{state="starting";if !at.IsZero(){state="live";_,fresh:=nexusFrameWithAge(frame,a.now().Sub(a.start));if !fresh||ok==0{state="unavailable"}}}};var observed any;if !at.IsZero(){observed=at.UTC().Format(time.RFC3339Nano)};return map[string]any{"enabled":enabled,"interval_seconds":1,"health":map[string]any{"state":state,"last_observed_at":observed,"instances_ok":ok,"instances_failed":failed}}}
func(a *nexusLiveAPI)remote(w http.ResponseWriter,r *http.Request){
 if r.URL.RawQuery!=""{nexusFail(w,400,"invalid_request");return};path:=strings.TrimPrefix(r.URL.Path,nexusNamespace)
 if path=="/status"&&r.Method=="GET"{nexusJSON(w,200,a.status());return}
 if path=="/counters"&&r.Method=="GET"{enabled,e:=a.enabled();a.mu.Lock();frame,at:=a.frame,a.at;if enabled{a.demandAt=a.now()};a.mu.Unlock();if e!=nil{nexusFail(w,503,"configuration_unavailable");return};if !enabled{frame=nexusFrame{Schema:1,Epoch:frame.Epoch,Sequence:frame.Sequence,Enabled:false,FrameAgeNS:"0",Instances:[]nexusInstance{}}}else{var fresh bool;frame,fresh=nexusFrameWithAge(frame,a.now().Sub(a.start));if at.IsZero()||!fresh{nexusFail(w,503,"counters_unavailable");return}};nexusJSON(w,200,frame);return}
 if path=="/settings"&&r.Method=="PATCH"{var body struct{Enabled *bool `json:"enabled"`};if nexusBody(w,r,[]string{"enabled"},&body)!=nil||body.Enabled==nil{nexusFail(w,400,"invalid_request");return};if a.setEnabled(*body.Enabled)!=nil{nexusFail(w,503,"configuration_unavailable");return};nexusJSON(w,200,a.status());return}
 if (path=="/ping"||path=="/torch")&&r.Method=="POST"{var identity nexusIdentity;if nexusBody(w,r,[]string{"instance","sid","username"},&identity)!=nil||!nexusValidIdentity(identity){nexusFail(w,400,"invalid_request");return};a.diagnostic(w,r,strings.TrimPrefix(path,"/"),identity);return}
 if path=="/status"||path=="/counters"||path=="/settings"||path=="/ping"||path=="/torch"{nexusFail(w,405,"method_not_allowed");return};nexusFail(w,404,"not_found")
}
func(a *nexusLiveAPI)diagnostic(w http.ResponseWriter,r *http.Request,kind string,identity nexusIdentity){
 enabled,e:=a.enabled();if e!=nil||!enabled{nexusFail(w,409,"telemetry_disabled");return};select{case a.actionSlots<-struct{}{}:defer func(){<-a.actionSlots}();default:nexusFail(w,429,"diagnostic_busy");return}
 if a.agent==nil{nexusFail(w,503,"diagnostic_unavailable");return};raw,_:=json.Marshal(identity);ctx,cancel:=context.WithTimeout(r.Context(),5*time.Second);defer cancel();status,body,e:=a.agent(ctx,"/api/nexus-live-traffic/"+kind,raw);if e!=nil||len(body)>256<<10||status!=200{nexusFail(w,503,"diagnostic_unavailable");return};var result any;if json.Unmarshal(body,&result)!=nil{nexusFail(w,503,"diagnostic_unavailable");return};nexusJSON(w,200,result)
}
func(a *nexusLiveAPI)browserRoutes(mux *http.ServeMux,csrf string){mux.HandleFunc("/api/nexus-live-traffic",func(w http.ResponseWriter,r *http.Request){
 if r.URL.RawQuery!=""{nexusFail(w,400,"invalid_request");return};view:=func()map[string]any{v:=a.status();cfg,e:=a.credentials();v["api_username"]="";v["has_api_password"]=false;if e==nil{v["api_username"]=cfg.Username;v["has_api_password"]=true};v["csrf"]=csrf;return v}
 if r.Method=="GET"{nexusJSON(w,200,view());return};if r.Method!="PATCH"{nexusFail(w,405,"method_not_allowed");return};if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-CSRF-Token")),[]byte(csrf))!=1{nexusFail(w,403,"reload_dashboard");return}
 var body struct{Enabled *bool `json:"enabled"`;Username *string `json:"api_username"`;Password *string `json:"api_password"`};if nexusBody(w,r,[]string{"enabled","api_username","api_password"},&body)!=nil{nexusFail(w,400,"invalid_request");return}
 if body.Enabled!=nil{if body.Username!=nil||body.Password!=nil||a.setEnabled(*body.Enabled)!=nil{nexusFail(w,400,"invalid_request");return}}else{if body.Username==nil||!nexusUsername.MatchString(*body.Username)||*body.Username==os.Getenv("DASHBOARD_USER")||body.Password!=nil&&*body.Password!=""&&(len(*body.Password)<16||len(*body.Password)>256)||a.agent==nil{nexusFail(w,400,"invalid_request");return};raw,_:=json.Marshal(map[string]any{"api_username":body.Username,"api_password":body.Password});status,_,e:=a.agent(r.Context(),"/api/nexus-live-traffic/credentials",raw);if e!=nil||status!=200{nexusFail(w,503,"configuration_unavailable");return}}
 nexusJSON(w,200,view())
})}
func nexusParseCounters(raw string,indexes map[string]int)([]nexusCounter,error){
 if len(raw)>512<<10||!utf8.ValidString(raw){return nil,nexusError("CLI_PROTOCOL")};rows:=[]nexusCounter{};header:=false;seenSID,seenIf:=map[string]bool{},map[string]bool{}
 for _,line:=range strings.Split(raw,"\n"){line=strings.TrimSpace(line);if line==""{continue};parts:=strings.Split(line,"|");for i:=range parts{parts[i]=strings.TrimSpace(parts[i])};if strings.Join(parts,",")==nexusColumns{header=true;continue};if !header{continue};if strings.Trim(line," -+|\r\t")==""{continue};if len(parts)!=7{if strings.HasSuffix(line,"#")||strings.HasSuffix(line,">"){continue};return nil,nexusError("CLI_PROTOCOL")};name,user,sid,ip,state:=parts[0],parts[1],parts[2],parts[3],parts[4];if state!="active"{continue};if !nexusInterfaceName.MatchString(name)||len(name)>15||!nexusPlainUsername(user)||!nexusSID.MatchString(sid)||strings.Contains(sid,"|")||net.ParseIP(ip)==nil||indexes[name]<=0||seenSID[sid]||seenIf[name]{return nil,nexusError("CLI_PROTOCOL")};for _,value:=range parts[5:]{n,e:=strconv.ParseUint(value,10,64);if e!=nil||strconv.FormatUint(n,10)!=value{return nil,nexusError("CLI_PROTOCOL")}};seenSID[sid]=true;seenIf[name]=true;rows=append(rows,nexusCounter{name,indexes[name],sid,user,ip,parts[5],parts[6]});if len(rows)>5000{return nil,nexusError("LIMIT_EXCEEDED")}}
 if !header{return nil,nexusError("CLI_PROTOCOL")};return rows,nil
}
func nexusFrameWithAge(frame nexusFrame,elapsed time.Duration)(nexusFrame,bool){
 if elapsed<0||!frame.Enabled||len(frame.Instances)!=38{return frame,false};oldest:=uint64(elapsed);for _,entry:=range frame.Instances{sample,e:=strconv.ParseUint(entry.SampleNS,10,64);span,e2:=strconv.ParseUint(entry.SpanNS,10,64);if e!=nil||e2!=nil||sample<span/2||sample-span/2>uint64(elapsed){return frame,false};start:=sample-span/2;if start<oldest{oldest=start}};age:=uint64(elapsed)-oldest;if age>=uint64(4*time.Second){return frame,false};frame.FrameAgeNS=strconv.FormatUint(age,10);return frame,true
}
func(a *nexusLiveAPI)resetFrame(enabled bool){a.mu.Lock();defer a.mu.Unlock();if a.frame.Enabled==enabled{return};raw:=make([]byte,16);if _,e:=rand.Read(raw);e!=nil{return};id:=hex.EncodeToString(raw);a.epoch=id[:8]+"-"+id[8:12]+"-"+id[12:16]+"-"+id[16:20]+"-"+id[20:];a.frame=nexusFrame{Schema:1,Epoch:a.epoch,Enabled:enabled,FrameAgeNS:"0",Instances:[]nexusInstance{}};a.at=time.Time{}}
func(a *nexusLiveAPI)collect(){
 enabled,e:=a.enabled();if e!=nil{return};a.resetFrame(enabled);if !enabled||a.read==nil{return};a.mu.RLock();epoch,demand:=a.epoch,a.demandAt;a.mu.RUnlock();if demand.IsZero()||a.now().Sub(demand)>=4*time.Second{return};before,e:=a.interfaces();if e!=nil{return};indexes:=map[string]int{};for _,link:=range before{indexes[link.Name]=link.Index};ctx,cancel:=context.WithTimeout(context.Background(),850*time.Millisecond);defer cancel();entries:=make([]nexusInstance,38);var wg sync.WaitGroup;slots:=make(chan struct{},4)
 for i:=range entries{wg.Add(1);go func(i int){defer wg.Done();item:=nexusInstance{Instance:i+1,Status:"unavailable",Sessions:[]nexusCounter{}};code:="CLI_UNAVAILABLE";start:=a.now();select{case slots<-struct{}{}:defer func(){<-slots}();start=a.now();call,stop:=context.WithTimeout(ctx,200*time.Millisecond);raw,err:=a.read(call,2001+i,"show sessions "+nexusColumns);stop();if err==nil{if rows,err:=nexusParseCounters(raw,indexes);err==nil{item.Status="ok";item.Sessions=rows}else{code="CLI_PROTOCOL"}};case <-ctx.Done():code="CLI_TIMEOUT"};end:=a.now();item.SampleNS=strconv.FormatInt(start.Add(end.Sub(start)/2).Sub(a.start).Nanoseconds(),10);item.SpanNS=strconv.FormatInt(end.Sub(start).Nanoseconds(),10);if item.Status!="ok"{item.ErrorCode=&code};entries[i]=item}(i)};wg.Wait()
 after,e:=a.interfaces();if e!=nil{return};fresh:=map[string]int{};for _,link:=range after{fresh[link.Name]=link.Index};count:=0;allIf:=map[string]bool{};for i:=range entries{for _,row:=range entries[i].Sessions{if fresh[row.IfName]!=row.IfIndex||allIf[row.IfName]{code:="INTERFACE_UNAVAILABLE";entries[i].Status="unavailable";entries[i].ErrorCode=&code;entries[i].Sessions=[]nexusCounter{};break};allIf[row.IfName]=true};count+=len(entries[i].Sessions)};if count>nexusMaxRows{return};a.mu.Lock();defer a.mu.Unlock();if a.epoch!=epoch||!a.frame.Enabled{return};next,valid:=nexusFrameWithAge(nexusFrame{Schema:1,Epoch:a.epoch,Sequence:a.frame.Sequence+1,Enabled:true,Instances:entries},a.now().Sub(a.start));if !valid{return};raw,_:=json.Marshal(next);if len(raw)<=nexusMaxFrame{a.frame=next;a.at=a.now()}
}
func(a *nexusLiveAPI)loop(){a.collect();ticker:=time.NewTicker(time.Second);defer ticker.Stop();for range ticker.C{a.collect()}}
func nexusConfigProxy(socket string)nexusAgentRequest{client:=&http.Client{Timeout:6*time.Second,Transport:&http.Transport{DialContext:func(ctx context.Context,_,_ string)(net.Conn,error){return (&net.Dialer{Timeout:time.Second}).DialContext(ctx,"unix",socket)},MaxIdleConns:2,MaxIdleConnsPerHost:2}};return func(ctx context.Context,path string,body []byte)(int,[]byte,error){if path!="/api/nexus-live-traffic/settings"&&path!="/api/nexus-live-traffic/credentials"&&path!="/api/nexus-live-traffic/ping"&&path!="/api/nexus-live-traffic/torch"{return 0,nil,nexusError("invalid_request")};req,e:=http.NewRequestWithContext(ctx,"POST","http://config-agent"+path,bytes.NewReader(body));if e!=nil{return 0,nil,e};req.Header.Set("Content-Type","application/json");res,e:=client.Do(req);if e!=nil{return 0,nil,nexusError("agent_unavailable")};defer res.Body.Close();raw,e:=io.ReadAll(io.LimitReader(res.Body,(256<<10)+1));if e!=nil||len(raw)>256<<10{return 0,nil,nexusError("agent_unavailable")};return res.StatusCode,raw,nil}}

// Kept separate so tests can check credentials without touching any live path.
func nexusReplaceCredentials(old nexusCredentials,username,password string)(nexusCredentials,error){if !nexusUsername.MatchString(username)||username==os.Getenv("DASHBOARD_USER"){return old,nexusError("invalid_request")};old.Username=username;if password!=""{if len(password)<16||len(password)>256{return old,nexusError("invalid_request")};salt:=make([]byte,32);if _,e:=rand.Read(salt);e!=nil{return old,nexusError("configuration_unavailable")};old.Salt=hex.EncodeToString(salt);old.Iterations=200000;old.PasswordHash=hex.EncodeToString(nexusPasswordHash(password,salt,old.Iterations))};return old,nil}

