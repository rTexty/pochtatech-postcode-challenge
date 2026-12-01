import { randomBytes } from 'node:crypto';
import { hashPassword } from './auth.js';
import { commandTx, getMeta } from './db.js';
import { nowIso, randomId, requireNonEmptyString } from './util.js';

// Local operator access to the DB is the trust boundary for initial identities.
export function provisionUser(db, {login, name, role, region, capabilities, password}) {
  if (getMeta(db,'runtimeMode') !== 'operational') throw Error('operational database required');
  for (const [key,value] of Object.entries({login,name,role,region})) requireNonEmptyString(value,key,120);
  if (typeof password !== 'string' || password.length < 16 || password.length > 512) throw Error('password must contain 16 to 512 characters');
  if (!Array.isArray(capabilities) || capabilities.length > 100 || capabilities.some(cap=>typeof cap !== 'string' || !/^[a-z][a-z0-9.]{1,79}$/.test(cap) || cap.startsWith('demo.'))) throw Error('invalid capability list');
  const salt = randomBytes(24).toString('hex');
  const hash = hashPassword(password,salt);
  const id = randomId('user');
  commandTx(db, {}, ctx => {
    const at = nowIso();
    db.prepare('INSERT INTO users(id,login,name,role,password_hash,salt,region,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,login,name,role,hash,salt,region,at);
    const grant = db.prepare('INSERT INTO grants(id,user_id,capability,scope_json,valid_from,created_at,seq) VALUES(?,?,?,?,?,?,?)');
    for (const cap of new Set(capabilities)) grant.run(randomId('grant'),id,cap,JSON.stringify({region}),at,at,ctx.seq);
    ctx.emit({type:'operator.provisioned',entityId:id,entityVersion:1,scope:{region},payload:{capabilities}});
    return {entityId:id,version:1};
  });
  return id;
}
