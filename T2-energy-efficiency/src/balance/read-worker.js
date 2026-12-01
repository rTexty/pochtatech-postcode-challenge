import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { forbiddenError } from '../util.js';
import { currentSession, validateCsrf } from '../auth.js';

const {file,name,operation,body,headers} = workerData;
const db = new DatabaseSync(file,{readOnly:true});
try {
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000');
  const service = await import('./'+name+'.js');
  const refresh = () => {
    const live = currentSession(db,{headers});
    validateCsrf(live,{headers});
    return live.user;
  };
  const data=await service.run({db,user:refresh(),operation,body,refresh,command:()=>{throw forbiddenError('read-only calculation');}});
  parentPort.postMessage({data});
} catch (error) {
  parentPort.postMessage({error:{message:error.status ? error.message : 'analytical calculation failed',status:error.status ?? 500,code:error.status ? error.code : 'internal_error',details:error.status ? error.details : null}});
} finally { db.close(); }
