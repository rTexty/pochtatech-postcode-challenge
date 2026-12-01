import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, get, all } from '../src/db.js';
import { seedDatabase, FIXTURE_CLOCK_MS } from '../src/seed.js';
import { computeHomeQuote, computeBusinessQuote, homeQuoteInput, positiveBusinessQuoteInput } from '../src/quotes.js';
import { creditMath, computeHomeTermsScenario } from '../src/model.js';
import { computeFunnel } from '../src/funnel.js';
import { iso } from '../src/util.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidenceDir = path.join(root, 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });
const db = openDatabase(':memory:');
seedDatabase(db);

const spread = computeHomeQuote(db, homeQuoteInput('spread', iso(FIXTURE_CLOCK_MS)), FIXTURE_CLOCK_MS, 'evidence-home-spread');
const cluster = computeHomeQuote(db, homeQuoteInput('cluster', iso(FIXTURE_CLOCK_MS)), FIXTURE_CLOCK_MS, 'evidence-home-cluster');
const slots = Array.from({ length: 20 }, (_, i) => `slot-b${String(i + 1).padStart(2, '0')}`);
const firm = get(db, 'SELECT * FROM firm WHERE id = ?', 'firm-prospect');
const business = computeBusinessQuote(db, positiveBusinessQuoteInput(slots), FIXTURE_CLOCK_MS, firm, 'evidence-business-positive');
const funnel = computeFunnel(db, { experimentId: 'g3-reconstructed-six', cycle: 'cycle-1', asOf: '2026-03-22T00:00:00.000Z' });
const credit = creditMath({ windows: 20, missBp: 200, periodRemaining: 2, yearRemaining: 12 });
const homeActions = Array.from({ length: 12 }, (_, i) => ({ mode: 'active', storage: i % 3 === 1 ? 'current' : 'none', packaging: i % 3 === 1, pickup: i % 4 === 2, missed: false }));
const prepayment = Object.fromEntries(['monthly', 'annual_list', 'annual_5pct', 'annual_10pct', 'annual_5pct_storage_carry'].map((variant) => [variant, computeHomeTermsScenario({ variant, actions: homeActions })]));

const invoiceLines = all(db, 'SELECT type, locationId, amountKop, originId FROM invoice_line WHERE invoiceId = ? ORDER BY rowid', 'inv-nov');
const reconciliation = {
  generatedAt: new Date().toISOString(),
  provenance: 'deterministic local synthetic evidence export; no external service calls',
  anchors: {
    homeSpread: { buyerNetKop: spread.buyerNetKop, paybackPeriod: spread.paybackPeriod, postageKop: spread.evidence.postageKop, outcome: spread.outcome },
    homeCluster: { buyerNetKop: cluster.buyerNetKop, paybackPeriod: cluster.paybackPeriod, outcome: cluster.outcome },
    business: { meterKop: business.meterKop, wrapperKop: business.feeKop, totalBeforeVatKop: business.totalBeforeVatKop, expectedCreditKop: business.creditExposure.expectedKop, outcome: business.outcome },
    creditStress: credit,
    funnel,
    invoiceSeed: { id: 'inv-nov', initialTotalKop: 1928000, servedMeterLines: invoiceLines.filter((x) => x.type === 'meter').length }
  },
  quotes: { spread, cluster, business },
  homePrepayment: prepayment
};
fs.writeFileSync(path.join(evidenceDir, 'demo-reconciliation.json'), `${JSON.stringify(reconciliation, null, 2)}\n`);
fs.writeFileSync(path.join(evidenceDir, 'invoice-lines.csv'), ['type,locationId,amountKop,originId', ...invoiceLines.map((x) => [x.type, x.locationId ?? '', x.amountKop, x.originId].join(','))].join('\n') + '\n');
fs.writeFileSync(path.join(evidenceDir, 'funnel.json'), `${JSON.stringify(funnel, null, 2)}\n`);
db.close();
console.log('wrote evidence/demo-reconciliation.json, evidence/invoice-lines.csv, evidence/funnel.json');
console.log(JSON.stringify(reconciliation.anchors, null, 2));
