package main

// A separate, narrow root process. It never constructs configAgent/applyEngine
// or invokes any startup recovery or local-subscriber publisher.
import (
 "bytes"
 "context"
 "encoding/json"
 "io"
 "math"
 "net"
 "net/http"
 "net/netip"
 "os"
 "os/exec"
 "strconv"
 "strings"
 "sync"
 "syscall"
 "time"
)

type nexusProbe func(context.Context,string,string)(map[string]any,error)
type nexusAgent struct {
 read nexusSessionRead
 ping nexusProbe
 torch nexusProbe
 interfaces func()([]net.Interface,error)
 credentials func()(nexusCredentials,error)
 save func(nexusCredentials)error
 mutation sync.Mutex
 probe chan struct{}
 requests chan struct{}
 peerAllowed func(nexusPeerIdentity)bool
}
type nexusPeerKey struct{}
type nexusPeerIdentity struct{UID int;PID int}
func nexusSaveCredentials(value nexusCredentials)error{raw,e:=json.Marshal(value);if e!=nil{return nexusError("configuration_unavailable")};return nexusAtomicWrite(nexusCredentialPath,append(raw,'\n'),0,0640)}
func newNexusAgent(read nexusSessionRead,ping,torch nexusProbe)*nexusAgent{return &nexusAgent{read:read,ping:ping,torch:torch,interfaces:net.Interfaces,credentials:nexusLoadCredentials,save:nexusSaveCredentials,probe:make(chan struct{},1),requests:make(chan struct{},8),peerAllowed:nexusDashboardPeer}}
func(a *nexusAgent)identity(ctx context.Context,in nexusIdentity)(nexusCounter,error){
 if !nexusValidIdentity(in){return nexusCounter{},nexusError("invalid_request")};links,e:=a.interfaces();if e!=nil{return nexusCounter{},nexusError("session_unavailable")};indexes:=map[string]int{};for _,link:=range links{indexes[link.Name]=link.Index};call,cancel:=context.WithTimeout(ctx,300*time.Millisecond);defer cancel();raw,e:=a.read(call,2000+in.Instance,"show sessions "+nexusColumns);if e!=nil{return nexusCounter{},nexusError("session_unavailable")};rows,e:=nexusParseCounters(raw,indexes);if e!=nil{return nexusCounter{},nexusError("session_unavailable")};var found *nexusCounter;for _,row:=range rows{if row.SID==in.SID&&row.Username==in.Username{if found!=nil{return nexusCounter{},nexusError("session_unavailable")};copy:=row;found=&copy}};if found==nil{return nexusCounter{},nexusError("session_unavailable")};fresh,e:=a.interfaces();if e!=nil{return nexusCounter{},nexusError("session_unavailable")};for _,link:=range fresh{if link.Name==found.IfName&&link.Index==found.IfIndex{return *found,nil}};return nexusCounter{},nexusError("session_unavailable")
}
func nexusPeerContext(ctx context.Context,conn net.Conn)context.Context{
 peer:=nexusPeerIdentity{UID:-1,PID:-1};if unix,ok:=conn.(*net.UnixConn);ok{if raw,e:=unix.SyscallConn();e==nil{_ = raw.Control(func(fd uintptr){if cred,e:=syscall.GetsockoptUcred(int(fd),syscall.SOL_SOCKET,syscall.SO_PEERCRED);e==nil{peer=nexusPeerIdentity{int(cred.Uid),int(cred.Pid)}}})}};return context.WithValue(ctx,nexusPeerKey{},peer)
}
func nexusProcRead(path string)([]byte,error){f,e:=os.Open(path);if e!=nil{return nil,e};defer f.Close();raw,e:=io.ReadAll(io.LimitReader(f,65537));if e!=nil||len(raw)>65536{return nil,nexusError("forbidden")};return raw,nil}
func nexusProcessStart(raw []byte)string{end:=bytes.LastIndexByte(raw,')');if end<0{return ""};fields:=strings.Fields(string(raw[end+1:]));if len(fields)<20{return ""};if _,e:=strconv.ParseUint(fields[19],10,64);e!=nil{return ""};return fields[19]}
func nexusCheckDashboardPeer(peer nexusPeerIdentity,read func(string)([]byte,error),readlink func(string)(string,error))bool{
 if peer.UID==0{return true};if peer.UID<1||peer.PID<2{return false};base:="/proc/"+strconv.Itoa(peer.PID)+"/";first,e:=read(base+"stat");if e!=nil||nexusProcessStart(first)==""{return false};group,e:=read(base+"cgroup");if e!=nil||string(group)!="0::/system.slice/isp-dashboard.service\n"{return false};exe,e:=readlink(base+"exe");if e!=nil||exe!="/opt/isp-dashboard/isp-dashboard"{return false};cmd,e:=read(base+"cmdline");if e!=nil||string(cmd)!="/opt/isp-dashboard/isp-dashboard\x00"{return false};status,e:=read(base+"status");if e!=nil{return false};uidOK:=false;for _,line:=range strings.Split(string(status),"\n"){if strings.HasPrefix(line,"Uid:"){fields:=strings.Fields(line);if len(fields)!=5{return false};uidOK=true;for _,value:=range fields[1:]{if value!=strconv.Itoa(peer.UID){uidOK=false}}}};last,e:=read(base+"stat");return e==nil&&uidOK&&nexusProcessStart(first)==nexusProcessStart(last)
}
type nexusUnitIdentity struct{PID int;Start uint64}
type nexusLimitedWriter struct{bytes.Buffer;maximum int}
func(w *nexusLimitedWriter)Write(raw []byte)(int,error){if w.Len()+len(raw)>w.maximum{return 0,io.ErrShortBuffer};return w.Buffer.Write(raw)}
func nexusReadDashboardUnit()(nexusUnitIdentity,error){
 ctx,cancel:=context.WithTimeout(context.Background(),300*time.Millisecond);defer cancel();cmd:=exec.CommandContext(ctx,"/usr/bin/systemctl","show","--property=MainPID","--property=ExecMainStartTimestampMonotonic","--property=ExecStart","isp-dashboard.service");out:=&nexusLimitedWriter{maximum:4096};cmd.Stdout=out;cmd.Stderr=io.Discard;cmd.Env=[]string{"PATH=/usr/bin:/bin","LANG=C","LC_ALL=C","HOME=/nonexistent"};if cmd.Run()!=nil{return nexusUnitIdentity{},nexusError("forbidden")};fields:=map[string]string{};for _,line:=range strings.Split(strings.TrimSpace(out.String()),"\n"){pair:=strings.SplitN(line,"=",2);if len(pair)!=2||fields[pair[0]]!=""{return nexusUnitIdentity{},nexusError("forbidden")};fields[pair[0]]=pair[1]};if len(fields)!=3{return nexusUnitIdentity{},nexusError("forbidden")};pid,e:=strconv.Atoi(fields["MainPID"]);start,e2:=strconv.ParseUint(fields["ExecMainStartTimestampMonotonic"],10,64);command:=fields["ExecStart"];if e!=nil||e2!=nil||pid<2||start==0||strings.Count(command,"path=")!=1||strings.Count(command,"argv[]=")!=1||!strings.HasPrefix(command,"{ path=/opt/isp-dashboard/isp-dashboard ; argv[]=/opt/isp-dashboard/isp-dashboard ; "){return nexusUnitIdentity{},nexusError("forbidden")};return nexusUnitIdentity{pid,start},nil
}
func nexusServicePeer(peer nexusPeerIdentity,unit func()(nexusUnitIdentity,error),read func(string)([]byte,error),readlink func(string)(string,error))bool{
 if peer.UID==0{return true};if peer.UID<1||peer.PID<2{return false};first,e:=unit();if e!=nil||first.PID!=peer.PID{return false};base:="/proc/"+strconv.Itoa(peer.PID)+"/";start:=""
 if raw,e:=read(base+"stat");e==nil{start=nexusProcessStart(raw);if start==""{return false}}else if !os.IsPermission(e){return false}
 if raw,e:=read(base+"cgroup");e==nil{if string(raw)!="0::/system.slice/isp-dashboard.service\n"{return false}}else if !os.IsPermission(e){return false}
 if raw,e:=read(base+"cmdline");e==nil{if string(raw)!="/opt/isp-dashboard/isp-dashboard\x00"{return false}}else if !os.IsPermission(e){return false}
 if exe,e:=readlink(base+"exe");e==nil{if exe!="/opt/isp-dashboard/isp-dashboard"{return false}}else if !os.IsPermission(e){return false}
 if raw,e:=read(base+"status");e==nil{found:=false;for _,line:=range strings.Split(string(raw),"\n"){if strings.HasPrefix(line,"Uid:"){values:=strings.Fields(line);if len(values)!=5{return false};for _,value:=range values[1:]{if value!=strconv.Itoa(peer.UID){return false}};found=true}};if !found{return false}}else if !os.IsPermission(e){return false}
 if start!=""{last,e:=read(base+"stat");if e!=nil||nexusProcessStart(last)!=start{return false}};last,e:=unit();return e==nil&&last==first
}
func nexusDashboardPeer(peer nexusPeerIdentity)bool{return nexusServicePeer(peer,nexusReadDashboardUnit,nexusProcRead,os.Readlink)}
func(a *nexusAgent)ServeHTTP(w http.ResponseWriter,r *http.Request){
 peer,ok:=r.Context().Value(nexusPeerKey{}).(nexusPeerIdentity);cfg,e:=a.credentials();if !ok||e!=nil||cfg.DashboardUnit!="isp-dashboard.service"||a.peerAllowed==nil||!a.peerAllowed(peer){nexusFail(w,403,"forbidden");return};select{case a.requests<-struct{}{}:defer func(){<-a.requests}();default:nexusFail(w,429,"busy");return};if r.Method!="POST"{nexusFail(w,405,"method_not_allowed");return};if r.URL.RawQuery!=""{nexusFail(w,400,"invalid_request");return}
 switch r.URL.Path{
 case "/api/nexus-live-traffic/settings":
  var body struct{Enabled *bool `json:"enabled"`};if nexusBody(w,r,[]string{"enabled"},&body)!=nil||body.Enabled==nil{nexusFail(w,400,"invalid_request");return};a.mutation.Lock();defer a.mutation.Unlock();current,e:=a.credentials();if e!=nil{nexusFail(w,503,"configuration_unavailable");return};current.Enabled=*body.Enabled;if a.save(current)!=nil{nexusFail(w,503,"configuration_unavailable");return};nexusJSON(w,200,map[string]bool{"enabled":current.Enabled})
 case "/api/nexus-live-traffic/credentials":
  var body struct{Username *string `json:"api_username"`;Password *string `json:"api_password"`};if nexusBody(w,r,[]string{"api_username","api_password"},&body)!=nil||body.Username==nil{nexusFail(w,400,"invalid_request");return};a.mutation.Lock();defer a.mutation.Unlock();current,e:=a.credentials();if e!=nil{nexusFail(w,503,"configuration_unavailable");return};password:="";if body.Password!=nil{password=*body.Password};next,e:=nexusReplaceCredentials(current,*body.Username,password);if e!=nil{nexusFail(w,400,"invalid_request");return};if a.save(next)!=nil{nexusFail(w,503,"configuration_unavailable");return};nexusJSON(w,200,map[string]bool{"saved":true})
 case "/api/nexus-live-traffic/ping","/api/nexus-live-traffic/torch":
  if !cfg.Enabled{nexusFail(w,409,"telemetry_disabled");return};var in nexusIdentity;if nexusBody(w,r,[]string{"instance","sid","username"},&in)!=nil||!nexusValidIdentity(in){nexusFail(w,400,"invalid_request");return};select{case a.probe<-struct{}{}:defer func(){<-a.probe}();default:nexusFail(w,429,"diagnostic_busy");return};ctx,cancel:=context.WithTimeout(r.Context(),5*time.Second);defer cancel();before,e:=a.identity(ctx,in);if e!=nil{nexusFail(w,409,"session_unavailable");return};isTorch:=strings.HasSuffix(r.URL.Path,"/torch");address,err:=netip.ParseAddr(before.IP);if err!=nil||(isTorch&&!address.Is4()){nexusFail(w,409,"diagnostic_unsupported");return};probe:=a.ping;if isTorch{probe=a.torch};if probe==nil{nexusFail(w,503,"diagnostic_unavailable");return};result,e:=probe(ctx,before.IfName,before.IP);if e!=nil{nexusFail(w,503,"diagnostic_unavailable");return};after,e:=a.identity(ctx,in);if e!=nil||after.IfName!=before.IfName||after.IfIndex!=before.IfIndex||after.IP!=before.IP{nexusFail(w,409,"session_changed");return};var view any;if isTorch{view,e=nexusTorchView(result,before.IP)}else{view,e=nexusPingView(result)};if e!=nil{nexusFail(w,503,"diagnostic_unavailable");return};nexusJSON(w,200,view)
 default:nexusFail(w,404,"not_found")
 }
}
func nexusPingView(input map[string]any)(map[string]any,error){raw,e:=json.Marshal(input);if e!=nil||len(raw)>8192{return nil,nexusError("diagnostic_unavailable")};var value struct{Reachable *bool `json:"reachable"`;RTT *float64 `json:"rtt_ms"`;Bytes *int `json:"bytes"`;TTL *int `json:"ttl"`};if json.Unmarshal(raw,&value)!=nil||value.Reachable==nil{return nil,nexusError("diagnostic_unavailable")};var rtt,bytes,ttl any;if *value.Reachable{if value.RTT==nil||math.IsNaN(*value.RTT)||math.IsInf(*value.RTT,0)||*value.RTT<0||*value.RTT>5000{return nil,nexusError("diagnostic_unavailable")};rtt=*value.RTT;if value.Bytes!=nil&&*value.Bytes>0&&*value.Bytes<=65535{bytes=*value.Bytes};if value.TTL!=nil&&*value.TTL>=0&&*value.TTL<=255{ttl=*value.TTL}};return map[string]any{"at":time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),"reachable":*value.Reachable,"rtt_ms":rtt,"bytes":bytes,"ttl":ttl},nil}
func nexusTorchView(input map[string]any,subscriberIP string)(map[string]any,error){
 raw,e:=json.Marshal(input);if e!=nil||len(raw)>256<<10{return nil,nexusError("diagnostic_unavailable")};var value struct{Packets int `json:"packets"`;Seconds float64 `json:"sample_seconds"`;Flows []struct{Source string `json:"source"`;Destination string `json:"destination"`;Protocol string `json:"protocol"`;SourcePort uint16 `json:"src_port"`;DestinationPort uint16 `json:"dst_port"`;Packets int `json:"packets"`;Mbps float64 `json:"mbps"`} `json:"flows"`};if json.Unmarshal(raw,&value)!=nil||value.Packets<0||value.Packets>512||value.Seconds<=0||value.Seconds>5||len(value.Flows)>100{return nil,nexusError("diagnostic_unavailable")};subscriber,e:=netip.ParseAddr(subscriberIP);if e!=nil||!subscriber.Is4(){return nil,nexusError("diagnostic_unavailable")};flows:=[]map[string]any{}
 for _,flow:=range value.Flows{src,a:=netip.ParseAddr(flow.Source);dst,b:=netip.ParseAddr(flow.Destination);rate:=flow.Mbps*1e6;if a!=nil||b!=nil||!src.Is4()||!dst.Is4()||(src==subscriber)==(dst==subscriber)||flow.Packets<1||flow.Packets>512||math.IsNaN(rate)||math.IsInf(rate,0)||rate<0||rate>9007199254740991{continue};protocol:=strings.ToLower(flow.Protocol);if len(protocol)>16||protocol==""||strings.IndexFunc(protocol,func(r rune)bool{return !(r>='a'&&r<='z'||r>='0'&&r<='9'||r=='-')})>=0{protocol="other"};var sourcePort,destinationPort any;if protocol=="tcp"||protocol=="udp"||protocol=="sctp"{sourcePort=int(flow.SourcePort);destinationPort=int(flow.DestinationPort)};upload,download:=0.0,0.0;if src==subscriber{upload=rate}else{download=rate};flows=append(flows,map[string]any{"src":src.String(),"dst":dst.String(),"protocol":protocol,"src_port":sourcePort,"dst_port":destinationPort,"upload_bps":upload,"download_bps":download,"packets":flow.Packets})}
 return map[string]any{"at":time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),"flows":flows,"packets":value.Packets,"sample_seconds":value.Seconds,"packet_limit":512,"limited":value.Packets>=512},nil
}
func runNexusAPIAgent(read nexusSessionRead,ping,torch nexusProbe){
 if os.Geteuid()!=0||os.Getenv("LISTEN_PID")!=strconv.Itoa(os.Getpid())||os.Getenv("LISTEN_FDS")!="1"{panic("nexus_api_agent_socket_required")};file:=os.NewFile(3,"nexus-api-socket");listener,e:=net.FileListener(file);file.Close();if e!=nil||listener.Addr().String()!=nexusAgentSocket{panic("nexus_api_agent_socket_required")};defer listener.Close();agent:=newNexusAgent(read,ping,torch);server:=&http.Server{Handler:agent,ConnContext:nexusPeerContext,ReadHeaderTimeout:2*time.Second,ReadTimeout:6*time.Second,WriteTimeout:7*time.Second,IdleTimeout:10*time.Second,MaxHeaderBytes:8192};if server.Serve(listener)!=http.ErrServerClosed{panic("nexus_api_agent_unavailable")}
}
