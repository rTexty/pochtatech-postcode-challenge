import { conflictError, notFoundError } from '../util.js';
import { migrate } from './planning-schema.js';
import { withRead } from './planning-context.js';
import {
  createProposal,
  freezeProposal,
  proposalList,
  updateProposal,
} from './planning-proposals.js';
import {
  createProgram,
  programGet,
  programUpdate,
  programsList,
} from './planning-programs.js';
import {
  agreementApprove,
  agreementCreate,
  programBindVerification,
  programRelease,
  programVerify,
} from './planning-assurance.js';
import {
  measurementLadderOp,
  mpiCliff,
  portfolio,
  scenario,
  tariffScenario,
} from './planning-scenarios.js';

export { migrate };

export async function run({ db, user, operation, body = {}, command, refresh, signal }) {
  if (!db || !user) throw new Error('planning stream requires db and user');
  if (signal?.aborted) throw conflictError('signal', 'operation aborted');
  if (typeof refresh === 'function') refresh();
  const mutations = new Set(['proposal-create', 'proposal-update', 'proposal-freeze', 'program-create',
    'program-update', 'program-verify', 'program-bind-verification', 'agreement-create', 'agreement-approve',
    'program-release']);
  if (mutations.has(operation) && typeof command !== 'function') {
    throw new Error('planning mutations require the shared command helper');
  }
  switch (operation) {
    case 'portfolio': return withRead(db, () => portfolio(db, user, body));
    case 'tariff': return withRead(db, () => tariffScenario(db, user, body));
    case 'ladder': return withRead(db, () => measurementLadderOp(db, user, body));
    case 'mpi': return withRead(db, () => mpiCliff(db, user, body));
    case 'scenario': return withRead(db, () => scenario(db, user, body));
    case 'proposals': return withRead(db, () => proposalList(db, user, body));
    case 'programs': return withRead(db, () => programsList(db, user, body));
    case 'program-get': return withRead(db, () => programGet(db, user, body));
    case 'proposal-create': return createProposal({ db, user, body, command });
    case 'proposal-update': return updateProposal({ db, user, body, command });
    case 'proposal-freeze': return freezeProposal({ db, user, body, command });
    case 'program-create': return createProgram({ db, user, body, command });
    case 'program-update': return programUpdate({ db, user, body, command });
    case 'program-verify': return programVerify({ db, user, body, command });
    case 'program-bind-verification': return programBindVerification({ db, user, body, command });
    case 'agreement-create': return agreementCreate({ db, user, body, command });
    case 'agreement-approve': return agreementApprove({ db, user, body, command });
    case 'program-release': return programRelease({ db, user, body, command });
    default: throw notFoundError(`unknown planning operation: ${operation}`);
  }
}

export const PLANNING_CAPABILITIES = ['planning.read', 'planning.write', 'planning.approve'];
export const PLANNING_OPERATIONS = ['portfolio', 'tariff', 'ladder', 'mpi', 'scenario', 'proposals',
  'programs', 'program-get', 'proposal-create', 'proposal-update', 'proposal-freeze', 'program-create',
  'program-update', 'program-verify', 'program-bind-verification', 'agreement-create', 'agreement-approve',
  'program-release'];
