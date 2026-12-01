// Postcard approvals (Swiss-Post model): a postcard proof must be explicitly
// approved before any reservation/print. Lifecycle:
// draft → proof_pending → approved → reserved → printed → mailed
// with cancel releasing the reserved entitlement at any pre-print stage.

import { randomId, sha256, requireObject, exactFields, requireString, requireEnum, badInput, conflict, notFound, iso } from '../util.js';
import { get, all, run, tx } from '../db.js';
import { MAX_POSTCARD_TEXT } from './catalog.js';
import { resolveHousehold } from './memberships.js';
import { reserveEntitlement, releaseEntitlement, consumeEntitlement, activatePhysicalService } from './entitlements.js';
import { syncPendingCheckouts } from './memberships.js';

function orderView(db, order) {
  if (!order) return null;
  const proofs = all(db, 'SELECT * FROM postcard_proof WHERE orderId = ? ORDER BY version', order.id);
  return {
    id: order.id, householdId: order.householdId, membershipId: order.membershipId,
    entitlementId: order.entitlementId, earlyCheckoutId: order.earlyCheckoutId,
    recipientLabel: order.recipientLabel, text: order.text, status: order.status,
    cancelReason: order.cancelReason, version: order.version,
    createdAt: iso(order.createdAt), updatedAt: iso(order.updatedAt),
    proofs: proofs.map((p) => ({
      id: p.id, version: p.version, status: p.status, textHash: p.textHash,
      preview: JSON.parse(p.previewJson ?? '{}'), decidedByActorId: p.decidedByActorId,
      decidedAt: p.decidedAt ? iso(p.decidedAt) : null, createdAt: iso(p.createdAt),
    })),
  };
}

function scopedOrder(db, orderId, householdId) {
  const order = get(db, 'SELECT * FROM postcard_order WHERE id = ?', orderId);
  if (!order || order.householdId !== householdId) throw notFound('Postcard order not found');
  return order;
}

export async function listPostcards(db, ctx, clockAt) {
  const household = resolveHousehold(db, ctx.actor);
  await syncPendingCheckouts(db, household.id, ctx, clockAt);
  const rows = all(db, 'SELECT * FROM postcard_order WHERE householdId = ? ORDER BY createdAt DESC LIMIT 50', household.id);
  return { postcards: rows.map((o) => orderView(db, o)) };
}

export async function getPostcard(db, ctx, orderId, clockAt) {
  const household = resolveHousehold(db, ctx.actor);
  await syncPendingCheckouts(db, household.id, ctx, clockAt);
  return { postcard: orderView(db, scopedOrder(db, orderId, household.id)) };
}

// POST /api/v2/consumer/postcards — create a draft.
export async function createPostcard(db, ctx, body, clockAt) {
  requireObject(body);
  exactFields(body, ['recipientLabel', 'text']);
  const household = resolveHousehold(db, ctx.actor);
  const recipientLabel = requireString(body.recipientLabel, 'recipientLabel', 1, 200);
  const text = requireString(body.text, 'text', 1, MAX_POSTCARD_TEXT);
  const id = randomId('pcard');
  run(db, `INSERT INTO postcard_order(id, householdId, membershipId, entitlementId, earlyCheckoutId, recipientLabel, text, status, cancelReason, createdAt, updatedAt, version)
    VALUES (?, ?, NULL, NULL, NULL, ?, ?, 'draft', NULL, ?, ?, 1)`, [id, household.id, recipientLabel, text, clockAt, clockAt]);
  return { postcard: orderView(db, get(db, 'SELECT * FROM postcard_order WHERE id = ?', id)) };
}

// POST /api/v2/consumer/postcards/:id/proof — submit a proof version for approval.
export async function submitProof(db, ctx, orderId, body, clockAt) {
  requireObject(body ?? {});
  exactFields(body ?? {}, ['text']);
  const household = resolveHousehold(db, ctx.actor);
  const order = scopedOrder(db, orderId, household.id);
  if (!['draft', 'proof_pending'].includes(order.status)) {
    throw conflict('INVALID_TRANSITION', `Cannot submit proof while status is '${order.status}'`, { status: order.status });
  }
  const text = body.text !== undefined ? requireString(body.text, 'text', 1, MAX_POSTCARD_TEXT) : order.text;
  const version = order.version + 1;
  const proofId = randomId('pproof');
  return await tx(db, async () => {
    run(db, 'INSERT INTO postcard_proof(id, orderId, version, textHash, previewJson, status, decidedByActorId, decidedAt, createdAt) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)', [
      proofId, order.id, version, sha256(`${order.recipientLabel}${text}`),
      JSON.stringify({ recipientLabel: order.recipientLabel, text, template: 'postcard-a6', scenarioKey: 'breakthrough-2026-12-demo' }),
      'pending', clockAt,
    ]);
    run(db, "UPDATE postcard_order SET text = ?, status = 'proof_pending', version = ?, updatedAt = ? WHERE id = ?", [text, version, clockAt, order.id]);
    return { postcard: orderView(db, get(db, 'SELECT * FROM postcard_order WHERE id = ?', order.id)) };
  });
}

// POST /api/v2/consumer/postcards/:id/decision — approve or reject the pending proof.
export async function decideProof(db, ctx, orderId, body, clockAt) {
  requireObject(body);
  exactFields(body, ['proofId', 'decision']);
  const household = resolveHousehold(db, ctx.actor);
  const order = scopedOrder(db, orderId, household.id);
  if (order.status !== 'proof_pending') throw conflict('INVALID_TRANSITION', 'No proof is pending approval', { status: order.status });
  const proof = get(db, 'SELECT * FROM postcard_proof WHERE id = ? AND orderId = ?', body.proofId, order.id);
  if (!proof || proof.status !== 'pending') throw notFound('Pending proof not found');
  const decision = requireEnum(body.decision, 'decision', ['approved', 'rejected']);
  return await tx(db, async () => {
    run(db, 'UPDATE postcard_proof SET status = ?, decidedByActorId = ?, decidedAt = ? WHERE id = ?', [decision, ctx.actor.id, clockAt, proof.id]);
    if (decision === 'approved') {
      run(db, "UPDATE postcard_order SET status = 'approved', updatedAt = ? WHERE id = ?", [clockAt, order.id]);
    } else {
      run(db, "UPDATE postcard_order SET status = 'draft', updatedAt = ? WHERE id = ?", [clockAt, order.id]);
    }
    return { postcard: orderView(db, get(db, 'SELECT * FROM postcard_order WHERE id = ?', order.id)) };
  });
}

// POST /api/v2/consumer/postcards/:id/reserve — bind a physical_service entitlement
// or a settled early-activation checkout, then reserve it for this order.
export async function reservePostcard(db, ctx, orderId, body, clockAt) {
  requireObject(body ?? {});
  exactFields(body ?? {}, ['entitlementId', 'checkoutId']);
  const household = resolveHousehold(db, ctx.actor);
  const order = scopedOrder(db, orderId, household.id);
  if (order.status !== 'approved') {
    throw conflict('PROOF_REQUIRED', 'Postcard proof must be approved before reservation', { status: order.status });
  }
  let entitlementId = body.entitlementId ?? null;
  let earlyCheckoutId = body.checkoutId ?? null;
  if (!entitlementId && !earlyCheckoutId) {
    const err = conflict('ENTITLEMENT_REQUIRED', 'Reservation requires a physical_service entitlement or a settled early-activation checkout', { status: order.status });
    err.status = 409; throw err;
  }
  return await tx(db, async () => {
    if (entitlementId) {
      const ent = reserveEntitlement(db, entitlementId, household.id, 'postcard_order', order.id, clockAt);
      if (ent.kind !== 'physical_service') throw conflict('NOT_ALLOWED', 'Entitlement is not a physical service', { kind: ent.kind });
      run(db, 'UPDATE postcard_order SET entitlementId = ?, status = \'reserved\', updatedAt = ? WHERE id = ?', [entitlementId, clockAt, order.id]);
    } else {
      const checkout = get(db, 'SELECT * FROM consumer_checkout WHERE id = ? AND householdId = ?', earlyCheckoutId, household.id);
      if (!checkout || checkout.purpose !== 'early_activation' || checkout.status !== 'succeeded') {
        throw conflict('NOT_ALLOWED', 'Early activation payment is not verified');
      }
      // Grant the service now, reserved for this order.
      const membership = get(db, 'SELECT * FROM membership WHERE householdId = ? ORDER BY createdAt DESC LIMIT 1', household.id);
      const result = activatePhysicalService(db, {
        householdId: household.id, membershipId: membership?.id, checkoutId: checkout.id,
        reservedByType: 'postcard_order', reservedById: order.id, clockAt,
      });
      run(db, 'UPDATE postcard_order SET entitlementId = ?, earlyCheckoutId = ?, status = \'reserved\', updatedAt = ? WHERE id = ?', [result.entitlement.id, checkout.id, clockAt, order.id]);
    }
    return { postcard: orderView(db, get(db, 'SELECT * FROM postcard_order WHERE id = ?', order.id)) };
  });
}

// POST /api/v2/consumer/postcards/:id/print — simulated print run (consumes entitlement).
export async function printPostcard(db, ctx, orderId, body, clockAt) {
  requireObject(body ?? {});
  exactFields(body ?? {}, []);
  const household = resolveHousehold(db, ctx.actor);
  const order = scopedOrder(db, orderId, household.id);
  if (order.status !== 'reserved') throw conflict('INVALID_TRANSITION', 'Order must be reserved before print', { status: order.status });
  return await tx(db, async () => {
    if (order.entitlementId) consumeEntitlement(db, order.entitlementId, clockAt);
    run(db, "UPDATE postcard_order SET status = 'printed', updatedAt = ? WHERE id = ?", [clockAt, order.id]);
    return { postcard: orderView(db, get(db, 'SELECT * FROM postcard_order WHERE id = ?', order.id)), simulation: 'print-run-simulated' };
  });
}

// POST /api/v2/consumer/postcards/:id/mail — mark as handed to mail stream (simulated).
export async function mailPostcard(db, ctx, orderId, body, clockAt) {
  requireObject(body ?? {});
  exactFields(body ?? {}, []);
  const household = resolveHousehold(db, ctx.actor);
  const order = scopedOrder(db, orderId, household.id);
  if (order.status !== 'printed') throw conflict('INVALID_TRANSITION', 'Order must be printed before mailing', { status: order.status });
  run(db, "UPDATE postcard_order SET status = 'mailed', updatedAt = ? WHERE id = ?", [clockAt, order.id]);
  return { postcard: orderView(db, get(db, 'SELECT * FROM postcard_order WHERE id = ?', order.id)), simulation: 'handoff-simulated' };
}

// POST /api/v2/consumer/postcards/:id/cancel — cancel pre-print orders, release entitlement.
export async function cancelPostcard(db, ctx, orderId, body, clockAt) {
  requireObject(body ?? {});
  exactFields(body ?? {}, ['reason']);
  const household = resolveHousehold(db, ctx.actor);
  const order = scopedOrder(db, orderId, household.id);
  if (!['draft', 'proof_pending', 'approved', 'reserved'].includes(order.status)) {
    throw conflict('INVALID_TRANSITION', `Cannot cancel an order in status '${order.status}'`, { status: order.status });
  }
  return await tx(db, async () => {
    if (order.entitlementId) releaseEntitlement(db, order.entitlementId, clockAt);
    run(db, "UPDATE postcard_order SET status = 'canceled', cancelReason = ?, updatedAt = ? WHERE id = ?", [
      typeof body.reason === 'string' ? body.reason.slice(0, 300) : null, clockAt, order.id,
    ]);
    return { postcard: orderView(db, get(db, 'SELECT * FROM postcard_order WHERE id = ?', order.id)) };
  });
}
