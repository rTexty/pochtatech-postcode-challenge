import {
  commitFlexibilityOffer,
  corporateReconciliationCsv,
  corporateReconciliationView,
  createFlexibilityOffer,
  createInterception,
  dispatchInterception,
  gradeReturn,
  intakeReturn,
  listCorporateReturns,
  merchantDecision,
  postBillingCorrection,
  releaseReturn
} from './service.js';

function idAt(pathname, pattern, index = 3) {
  const match = pathname.match(pattern);
  return match ? decodeURIComponent(match[index] ?? match[1]) : null;
}

export function corporateV2Query(db, pathname, actor, searchParams) {
  if (pathname === '/api/v2/corporate/returns') {
    return {
      data: listCorporateReturns(db, actor, {
        status: searchParams.get('status') ?? undefined,
        locationId: searchParams.get('locationId') ?? undefined,
        q: searchParams.get('q') ?? undefined,
        limit: searchParams.get('limit') ?? undefined,
        cursor: searchParams.get('cursor') ?? undefined
      })
    };
  }
  if (pathname === '/api/v2/corporate/billing/reconciliation') {
    const view = corporateReconciliationView(db, actor, searchParams.get('periodId'));
    return { data: view, csv: searchParams.get('format') === 'csv' ? corporateReconciliationCsv(view) : null };
  }
  return null;
}

export function corporateV2Mutation(db, pathname, input, actor, clockAt) {
  if (pathname === '/api/v2/corporate/returns/intake') return { result: intakeReturn(db, input, actor, clockAt), created: true };
  if (pathname === '/api/v2/corporate/flexibility/offers') return { result: createFlexibilityOffer(db, input, actor, clockAt), created: true };
  if (pathname === '/api/v2/corporate/billing/corrections') return { result: postBillingCorrection(db, input, actor, clockAt), created: true };

  const returnAction = pathname.match(/^\/api\/v2\/corporate\/returns\/([^/]+)\/(grade|merchant-decision|interception|dispatch|release)$/);
  if (returnAction) {
    const returnId = decodeURIComponent(returnAction[1]);
    const action = returnAction[2];
    if (action === 'grade') return { result: gradeReturn(db, returnId, input, actor, clockAt) };
    if (action === 'merchant-decision') return { result: merchantDecision(db, returnId, input, actor, clockAt) };
    if (action === 'interception') return { result: createInterception(db, returnId, input, actor, clockAt), created: true };
    if (action === 'dispatch') return { result: dispatchInterception(db, returnId, input, actor, clockAt) };
    if (action === 'release') return { result: releaseReturn(db, returnId, input, actor, clockAt) };
  }

  const offerId = idAt(pathname, /^\/api\/v2\/corporate\/flexibility\/offers\/([^/]+)\/commit$/, 1);
  if (offerId) return { result: commitFlexibilityOffer(db, offerId, input, actor, clockAt) };
  return null;
}
