import assert from 'node:assert/strict';
import {setTimeout as watchdog, clearTimeout as clearWatchdog} from 'node:timers';

// Keep real IPC. Advance only the client deadline, after the local broker
// actually receives the request. CPU contention must not race socket setup.
export function brokerDeadline(t,ms){
  const received=Promise.withResolvers(), closed=Promise.withResolvers();
  return {
    stall(res){
      res.socket.once('close',closed.resolve);
      received.resolve();
    },
    async check(start,expected){
      let timer;
      const guard=new Promise((_,reject)=>{
        timer=watchdog(()=>reject(Error('Test broker did not receive or close the request')),10000);
      });
      t.mock.timers.enable({apis:['setTimeout']});
      try{
        let settled=false;
        const pending=assert.rejects(start(ms).finally(()=>{settled=true;}),expected);
        await Promise.race([received.promise,guard,pending.then(()=>{throw Error('Failed before broker receipt');})]);
        t.mock.timers.tick(ms-1);
        await Promise.resolve();
        assert.equal(settled,false,'Request failed before the deadline');
        t.mock.timers.tick(1);
        await Promise.race([Promise.all([pending,closed.promise]),guard]);
      }finally{
        t.mock.timers.reset();
        clearWatchdog(timer);
      }
    }
  };
}
