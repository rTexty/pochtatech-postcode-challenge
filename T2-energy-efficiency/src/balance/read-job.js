import { Worker } from 'node:worker_threads';
import { validationError } from '../util.js';

let active=0;
export function readJob(data,signal) {
  if (active>=3) throw validationError('capacity','analytical workers are busy','analytics_busy',503);
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./read-worker.js',import.meta.url),{workerData:data,resourceLimits:{maxOldGenerationSizeMb:512}});
    active++;
    const cancel=()=>{reject(validationError('calculation','analysis cancelled','analysis_cancelled',503)); void worker.terminate();};
    const timer=setTimeout(cancel,60000);
    signal.addEventListener('abort',cancel,{once:true});
    worker.once('message',reply=>reply.error ? reject(Object.assign(new Error(reply.error.message),reply.error)) : resolve(reply.data));
    worker.once('error',reject);
    worker.once('exit',()=>{
      active--;
      clearTimeout(timer);
      signal.removeEventListener('abort',cancel);
      reject(new Error('analysis worker stopped before returning a result'));
    });
  });
}
