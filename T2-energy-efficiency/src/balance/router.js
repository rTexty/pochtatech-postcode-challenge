import { analysisRoutes } from './agent-analysis.js';
import * as reference from './reference.js';
import * as planning from './planning.js';
import * as intelligence from './intelligence.js';
import * as collaboration from './collaboration.js';
import { scopedAssistant, migrateAssistantAccess } from './assistant-access.js';
import * as assistant from './assistant.js';
import * as inspection from './inspection.js';
import * as field from './field.js';
import * as allocation from './allocation.js';
import { activeGrants } from '../auth.js';
import { readJob } from './read-job.js';
import { forbiddenError, malformedError, notFoundError } from '../util.js';

const services = new Map(Object.entries({reference,planning,intelligence,collaboration,assistant,inspection,field,allocation}));
const tools = new Set(['intelligence/scan','planning/portfolio',...analysisRoutes]);

export function migrateBalance(db) {
  db.exec('CREATE TABLE IF NOT EXISTS balance_schema_versions (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT');
  const revision = db.prepare('SELECT version FROM balance_schema_versions WHERE name=?');
  const remember = db.prepare('INSERT INTO balance_schema_versions VALUES(?,?) ON CONFLICT(name) DO UPDATE SET version=excluded.version');
  for (const [name,service] of services) {
    const existing = revision.get(name);
    const version = ({field:2, assistant:3, intelligence:3})[name] ?? 1;
    if (existing?.version === version) continue;
    if (existing && existing.version > version) throw Error('unsupported Balance schema version for ' + name);
    // The legacy planning upgrade owns a transaction to rebuild its foreign-key references.
    if (name === 'planning') service.migrate(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      if ((revision.get(name)?.version ?? 0) < version) {
        if (name !== 'planning') service.migrate(db);
        if (name === 'assistant') migrateAssistantAccess(db);
        remember.run(name,version);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
}

export async function balanceOperation({db,name,operation,body,user,refresh,command,signal,headers}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw malformedError('JSON object required');
  const service = services.get(name);
  if (!service) throw notFoundError('unknown Balance service');
  const file=db.prepare('PRAGMA database_list').all().find(row=>row.name==='main')?.file;
  if (file && headers && (name==='reference' && ['preview','impact','evaluate'].includes(operation) ||
      name==='intelligence' && operation==='scan')) {
    const permissions = () => JSON.stringify(activeGrants(db,refresh().id));
    const before = permissions();
    const data=await readJob({file,name,operation,body,headers},signal);
    if (before!==permissions()) throw forbiddenError('access changed during calculation');
    return data;
  }
  async function invoke(target,op,input) {
    if (!tools.has(target+'/'+op)) throw forbiddenError('tool is outside the computation catalog');
    if (file && headers && (target === 'intelligence' && op === 'scan' || target === 'reference' && op === 'preview')) {
      return balanceOperation({db,name:target,operation:op,body:input,user:refresh(),refresh,signal,headers});
    }
    const child = services.get(target);
    return child.run({db,user:refresh(),operation:op,body:input,refresh,signal,
      command:() => { throw forbiddenError('analytical tools have read-only authority'); }});
  }
  const request={db,user,operation,body,refresh,command,signal,invoke};
  return name==='assistant' ? scopedAssistant(service,request) : service.run(request);
}
