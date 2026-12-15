// FreeRADIUS v3.2 adapter. All dynamic request values are selected explicitly;
// usernames and the NAS-reported station identifier are hex, never raw JSON or
// a complete authentication packet. Credential attributes are never selected.
export function renderPostAuthModule(port){
 if(!Number.isSafeInteger(port)||port<1||port>65535)throw new Error('INTERNAL_PORT must be an integer between 1 and 65535.');
 return `rest nexus_auth_reply {
 connect_timeout = 0.2
 post-auth {
  uri = "http://127.0.0.1:${port}/internal/radius/post-auth"
  method = 'post'
  body = 'json'
  data = '{"nas_ip":"%{%{Packet-Src-IP-Address}:-%{Packet-Src-IPv6-Address}}","username_hex":"%{hex:&request:User-Name}","calling_station_id_hex":"%{hex:&request:Calling-Station-Id}","reply_code":"%{reply:Packet-Type}","auth_failure":"%{control:Tmp-String-9}"}'
  force_to = 'none'
  do_xlat = no
  timeout = 0.25
 }
 pool {
  start = 0
  min = 0
  max = 4
  spare = 0
  uses = 0
  retry_delay = 1
  lifetime = 0
  idle_timeout = 60
 }
}
`;
}

export function renderPostAuthSection(token){
 if(typeof token!=='string'||!/^[a-f0-9]{64}$/i.test(token))throw new Error('RADIUS_API_TOKEN must be 64 hexadecimal characters.');
 // In v3.2.5, default=1 changes only unset actions, not inherited fail=return.
 // Override every logger rcode, then return ok inside this same conditional;
 // otherwise a failed conditional can escape before an outer terminal ok.
 // force_to=none prevents even an unexpected response body adding reply attrs.
 // This previously unused scratch control attribute carries only our enum.
 // Match the exact comparison-only errors from the installed v3.2.5 PAP/CHAP
 // modules locally; raw Module-Failure-Message is never expanded or exported.
 // MS-CHAP's generic incorrect-response error also covers missing known hashes,
 // so it cannot safely establish a password comparison failure here.
 const terminal=`if (&request:User-Name) {
   update control {
    Tmp-String-9 := "unclassified"
   }
   if ("%{reply:Packet-Type}" == "Access-Reject") {
    if ((&control:Auth-Type == PAP && &request:Module-Failure-Message == 'pap: Cleartext password does not match "known good" password') || (&control:Auth-Type == CHAP && &request:Module-Failure-Message == 'chap: Password comparison failed: password is incorrect')) {
     update control {
      Tmp-String-9 := "credential_mismatch"
     }
    }
   }
   update control {
    REST-HTTP-Header := "Authorization: Bearer ${token}"
   }
   -nexus_auth_reply {
    reject = 1
    fail = 1
    ok = 1
    handled = 1
    invalid = 1
    userlock = 1
    notfound = 1
    noop = 1
    updated = 1
   }
   ok {
    ok = return
   }
  }
  ok {
   ok = return
  }`;
 return `post-auth {
  ${terminal}
  Post-Auth-Type REJECT {
   ${terminal}
  }
  Post-Auth-Type Challenge {
   ${terminal}
  }
 }`;
}
