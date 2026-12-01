import { DatabaseSync } from 'node:sqlite';
import { provisionUser } from '../src/provision.js';

const [login, name, role, region, ...capabilities] = process.argv.slice(2);
if (!process.env.BALANCE_DB || !region) throw Error('Set BALANCE_DB and BALANCE_USER_PASSWORD, then supply LOGIN NAME ROLE REGION [CAPABILITY ...]');
const db = new DatabaseSync(process.env.BALANCE_DB);
try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
  console.log(provisionUser(db,{login,name,role,region,capabilities,password:process.env.BALANCE_USER_PASSWORD}));
} finally { db.close(); }
