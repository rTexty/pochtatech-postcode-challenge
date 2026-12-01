// E2 consumer route dispatcher. E1 mounts these two entry points inside the
// existing GET/POST routing of src/server.js (see migration-requests/E2-*).
// All consumer routes require a household actor; writes additionally rely on
// the platform CSRF + Idempotency-Key + request_receipt envelope.

import { badInput, notFound } from '../util.js';
import { get } from '../db.js';
import {
  listPlans, adjudicatedDescriptor, resolveHousehold,
  createMembershipCheckout, createOncePackageCheckout, createEarlyActivationCheckout,
  createC2cAccessCheckout, syncConsumerCheckout, getCurrentMembership, cancelMembership,
  activateService, getEntitlements,
} from './memberships.js';
import { computeMembershipQuote, persistMembershipQuote } from './optimizer.js';
import {
  familyView, createInvitation, acceptInvitation, updateConsent, setMemberStatus,
  createMission, respondMission,
} from './family.js';
import {
  listPostcards, getPostcard, createPostcard, submitProof, decideProof,
  reservePostcard, printPostcard, mailPostcard, cancelPostcard,
} from './postcards.js';
import {
  listC2cSessions, getC2cSession, createC2cSession, inviteC2cSession, acceptC2cSession,
  updateC2cItem, declareC2cSession, weighC2cSession, agreeC2cSession, transitionC2cSession,
} from './c2c.js';
import { radarView } from './radar.js';
import { ensureConsumerSchema } from './schema.js';

export { ensureConsumerSchema };
export const CONSUMER_API_PREFIX = '/api/v2/consumer';

export function isConsumerReadPath(pathname) {
  return pathname === CONSUMER_API_PREFIX || pathname.startsWith(`${CONSUMER_API_PREFIX}/`);
}

export function isConsumerMutationPath(pathname) {
  return isConsumerReadPath(pathname);
}

function buildCtx(db, actor, transport, clockAt) {
  return {
    db,
    actor,
    household: resolveHousehold(db, actor),
    ownerKey: actor.householdId,
    idemKey: transport?.idemKey ?? null,
    config: transport?.config ?? null,
    returnBaseUrl: transport?.returnBaseUrl ?? null,
    billingService: transport?.billingService ?? null,
    clockAt,
  };
}

const dec = decodeURIComponent;

// GET dispatch — returns the `data` payload or null when not a consumer route.
export async function consumerQuery(db, pathname, actor, clockAt, searchParams = new URLSearchParams()) {
  if (!isConsumerReadPath(pathname)) return null;
  const ctx = buildCtx(db, actor, {}, clockAt);
  const rel = pathname.slice(CONSUMER_API_PREFIX.length) || '/';

  if (rel === '' || rel === '/') {
    return { overview: true, plans: listPlans(searchParams.get('scenarioKey') ?? undefined).plans.map((p) => p.id) };
  }
  if (rel === '/plans') return listPlans(searchParams.get('scenarioKey') ?? undefined);
  if (rel === '/adjudicated') return adjudicatedDescriptor();
  if (rel === '/memberships/current') return getCurrentMembership(db, ctx, clockAt);
  if (rel === '/entitlements') return getEntitlements(db, ctx, clockAt);
  if (rel === '/family') return familyView(db, ctx, clockAt);
  if (rel === '/radar') return radarView(db, ctx, clockAt);
  if (rel === '/postcards') return listPostcards(db, ctx, clockAt);
  const postcardGet = rel.match(/^\/postcards\/([^/]+)$/);
  if (postcardGet) return getPostcard(db, ctx, dec(postcardGet[1]), clockAt);
  if (rel === '/c2c/sessions') return listC2cSessions(db, ctx, clockAt);
  const c2cGet = rel.match(/^\/c2c\/sessions\/([^/]+)$/);
  if (c2cGet) return getC2cSession(db, ctx, dec(c2cGet[1]), clockAt);
  throw notFound('Consumer API route not found');
}

// POST dispatch — returns the domain result; E1 wraps it in {data} + receipt.
export async function consumerMutation(db, pathname, input, actor, clockAt, transport = {}) {
  if (!isConsumerMutationPath(pathname)) return null;
  const ctx = buildCtx(db, actor, transport, clockAt);
  const rel = pathname.slice(CONSUMER_API_PREFIX.length) || '/';

  if (rel === '/quotes/membership') {
    const output = computeMembershipQuote(input, clockAt);
    return persistMembershipQuote(db, output, input, ctx.ownerKey, actor.id, ctx.household.id, clockAt);
  }
  if (rel === '/memberships/checkout') return createMembershipCheckout(db, ctx, input, clockAt);
  if (rel === '/packages/once') return createOncePackageCheckout(db, ctx, input, clockAt);
  if (rel === '/c2c/access') return createC2cAccessCheckout(db, ctx, input, clockAt);

  const syncMatch = rel.match(/^\/checkouts\/([^/]+)\/sync$/);
  if (syncMatch) return syncConsumerCheckout(db, ctx, dec(syncMatch[1]), clockAt);

  const cancelMatch = rel.match(/^\/memberships\/([^/]+)\/cancel$/);
  if (cancelMatch) return cancelMembership(db, ctx, dec(cancelMatch[1]), clockAt);
  const earlyMatch = rel.match(/^\/memberships\/([^/]+)\/early-activation$/);
  if (earlyMatch) return createEarlyActivationCheckout(db, ctx, dec(earlyMatch[1]), input, clockAt);
  const activateMatch = rel.match(/^\/memberships\/([^/]+)\/services\/activate$/);
  if (activateMatch) return activateService(db, ctx, dec(activateMatch[1]), input, clockAt);

  if (rel === '/family/invitations') return createInvitation(db, ctx, input, clockAt);
  if (rel === '/family/invitations/accept') return acceptInvitation(db, ctx, input, clockAt);
  const consentMatch = rel.match(/^\/family\/members\/([^/]+)\/consent$/);
  if (consentMatch) return updateConsent(db, ctx, dec(consentMatch[1]), input, clockAt);
  const statusMatch = rel.match(/^\/family\/members\/([^/]+)\/status$/);
  if (statusMatch) return setMemberStatus(db, ctx, dec(statusMatch[1]), input, clockAt);
  if (rel === '/family/missions') return createMission(db, ctx, input, clockAt);
  const missionMatch = rel.match(/^\/family\/missions\/([^/]+)\/respond$/);
  if (missionMatch) return respondMission(db, ctx, dec(missionMatch[1]), input, clockAt);

  if (rel === '/postcards') return createPostcard(db, ctx, input, clockAt);
  const postcardAction = rel.match(/^\/postcards\/([^/]+)\/(proof|decision|reserve|print|mail|cancel)$/);
  if (postcardAction) {
    const [, id, action] = postcardAction;
    const fn = { proof: submitProof, decision: decideProof, reserve: reservePostcard, print: printPostcard, mail: mailPostcard, cancel: cancelPostcard }[action];
    return fn(db, ctx, dec(id), input, clockAt);
  }

  if (rel === '/c2c/sessions') return createC2cSession(db, ctx, input, clockAt);
  const c2cAction = rel.match(/^\/c2c\/sessions\/([^/]+)\/(invite|accept|item|declare|weigh|agreement|close|cancel|dispute)$/);
  if (c2cAction) {
    const [, id, action] = c2cAction;
    const fn = {
      invite: inviteC2cSession, accept: acceptC2cSession, item: updateC2cItem,
      declare: declareC2cSession, weigh: weighC2cSession, agreement: agreeC2cSession,
    }[action];
    if (fn) return fn(db, ctx, dec(id), input, clockAt);
    return transitionC2cSession(db, ctx, dec(id), action, input, clockAt);
  }

  throw notFound('Consumer API route not found');
}
