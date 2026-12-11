import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
let failures=0;
for(const dir of ['src','scripts','public','tests']) {
  for(const file of readdirSync(dir)) {
    if(!/\.(mjs|js)$/.test(file)) continue;
    const result=spawnSync(process.execPath,['--check',join(dir,file)],{stdio:'inherit'});
    if(result.status!==0) failures++;
  }
}
process.exitCode=failures?1:0;
