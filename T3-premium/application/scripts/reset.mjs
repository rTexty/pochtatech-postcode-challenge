import { resetDemo } from '../src/server.js';

resetDemo();
console.log(`deterministic demo database reset: ${process.env.PREMIUM_DB || process.env.T3_DB_PATH || 'data/t3.sqlite'} recreated from seed`);
