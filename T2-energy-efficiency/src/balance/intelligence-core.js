// Deterministic statistics for the intelligence stream.
// No database access. Monetary values are integer kopecks; coefficients are plain numbers.
// Algorithms follow the validated Fable experiments exp1 (EB baseline + detection),
// exp4 (expected-net-gain inspection allocation) and exp6 (multiplicity arithmetic).

export function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function variance(xs, ddof = 1) {
  if (xs.length <= ddof) return null;
  const m = mean(xs);
  return xs.reduce((sum, x) => sum + (x - m) ** 2, 0) / (xs.length - ddof);
}

// Robust scale: 1.4826 * MAD, consistent estimator for Gaussian sigma.
export function madSigma(xs) {
  const med = median(xs);
  if (med === null) return null;
  const mad = median(xs.map((x) => Math.abs(x - med)));
  const sigma = 1.4826 * mad;
  return sigma > 0 ? sigma : null;
}

// Ordinary least squares y = intercept + slope*x. Returns null when underdetermined.
export function ols(xs, ys) {
  const n = xs.length;
  if (n < 3 || xs.length !== ys.length) return null;
  const mx = mean(xs);
  const my = mean(ys);
  const sxx = xs.reduce((sum, x) => sum + (x - mx) ** 2, 0);
  if (sxx <= 0) return null;
  const sxy = xs.reduce((sum, x, i) => sum + (x - mx) * (ys[i] - my), 0);
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const resid = ys.map((y, i) => y - (intercept + slope * xs[i]));
  const sigma = Math.sqrt(resid.reduce((sum, r) => sum + r * r, 0) / Math.max(n - 2, 1));
  const seSlope = sigma / Math.sqrt(sxx);
  return { n, intercept, slope, sigma, seSlope, sxx, meanX: mx, meanY: my };
}

// Abramowitz-Stegun 7.1.26 erf approximation (|error| < 1.5e-7).
export function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

export function normalCdf(z) {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

export function twoSidedP(z) {
  if (!Number.isFinite(z)) return 1;
  return Math.min(1, Math.max(0, 2 * (1 - normalCdf(Math.abs(z)))));
}

// Benjamini-Hochberg FDR: returns boolean[] of rejected hypotheses at level q.
export function bhRejected(pvalues, q = 0.1) {
  const m = pvalues.length;
  const rejected = new Array(m).fill(false);
  if (!m || !(q > 0) || !(q <= 1)) return rejected;
  const order = pvalues.map((p, i) => [p, i]).sort((a, b) => a[0] - b[0]);
  let kStar = 0;
  for (let k = 1; k <= m; k += 1) {
    if (order[k - 1][0] <= (k / m) * q) kStar = k;
  }
  if (!kStar) return rejected;
  const threshold = (kStar / m) * q;
  for (let k = 0; k < kStar; k += 1) rejected[order[k][1]] = order[k][0] <= threshold;
  return rejected;
}

// Empirical-Bayes shrinkage of per-group slopes toward the precision-weighted group mean
// (exp1 eb_baseline): lambda = tau^2 / (tau^2 + se^2), tau^2 = max(var(beta) - mean(se^2), eps).
// items: [{ slope, se, group }]. Groups with fewer than 4 members keep their own slope,
// lambda = null (not estimable). Returns [{ lambda, slope }] aligned with input.
export function ebShrinkSlopes(items) {
  const out = items.map(() => ({ lambda: null, slope: null }));
  const groups = new Map();
  items.forEach((item, i) => {
    const key = item.group ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  for (const idxs of groups.values()) {
    if (idxs.length < 4) {
      for (const i of idxs) out[i] = { lambda: null, slope: items[i].slope };
      continue;
    }
    const betas = idxs.map((i) => items[i].slope);
    const ses = idxs.map((i) => Math.max(items[i].se, 1e-12));
    const weights = ses.map((se) => 1 / (se * se));
    const wSum = weights.reduce((a, b) => a + b, 0);
    const mu = betas.reduce((sum, b, i) => sum + weights[i] * b, 0) / wSum;
    const v = variance(betas, 1) ?? 0;
    const meanSe2 = mean(ses.map((se) => se * se));
    const tau2 = Math.max(v - meanSe2, 1e-9);
    for (let j = 0; j < idxs.length; j += 1) {
      const i = idxs[j];
      const lambda = tau2 / (tau2 + ses[j] * ses[j]);
      out[i] = { lambda, slope: lambda * betas[j] + (1 - lambda) * mu };
    }
  }
  return out;
}

// Trailing w-period mean of z-scores scaled by sqrt(w) (exp1 trailing detector).
export function trailingMeanZ(zs, w = 3) {
  if (!zs.length) return null;
  const tail = zs.slice(-w).filter((z) => Number.isFinite(z));
  if (!tail.length) return null;
  return (tail.reduce((a, b) => a + b, 0) / tail.length) * Math.sqrt(tail.length);
}

// One-sided CUSUM detector (exp1 cusum, k = allowance).
export function cusumZ(zs, k = 0.5) {
  let s = 0;
  let peak = 0;
  for (const z of zs) {
    if (!Number.isFinite(z)) continue;
    s = Math.max(0, s + z - k);
    peak = Math.max(peak, s);
  }
  return peak;
}

// exp4 posterior for the expected-net-gain inspection ranking.
// signalK: estimated annual recoverable-loss signal in kopecks (may be <= 0).
// billK: annual bill in kopecks. repairCostK/visitCostK: planning assumptions in kopecks.
// Returns { pFault, conditionalLossK, netGainK } — statistical estimates, not ledger money.
const ENG_GRID = (() => {
  const n = 160;
  const lo = Math.log(200_000);   // 2 000 RUB/yr in kopecks
  const hi = Math.log(50_000_000); // 500 000 RUB/yr in kopecks
  const pts = [];
  for (let i = 0; i < n; i += 1) pts.push(Math.exp(lo + ((hi - lo) * i) / (n - 1)));
  const sevMed = 1_400_000;       // 14 000 RUB/yr median severity
  const sevSig = 0.85;
  const logPrior = pts.map((g) => -0.5 * ((Math.log(g) - Math.log(sevMed)) / sevSig) ** 2 - Math.log(g));
  const maxLog = Math.max(...logPrior);
  const w = logPrior.map((v) => Math.exp(v - maxLog));
  const wSum = w.reduce((a, b) => a + b, 0);
  return pts.map((g, i) => ({ g, prior: w[i] / wSum }));
})();

const ENG_P_FAULT = 0.28;
const ENG_SIG_REL = 0.10;

export function expectedNetGain({ signalK, billK, repairCostK = 900_000, visitCostK = 900_000 }) {
  const s = Number(signalK);
  const bill = Number(billK);
  if (!Number.isFinite(s) || !Number.isFinite(bill) || bill <= 0 || s <= 0) {
    return { pFault: 0, conditionalLossK: 0, netGainK: -visitCostK };
  }
  const sd = Math.max(ENG_SIG_REL * bill, 1);
  const like0 = Math.exp(-0.5 * (s / sd) ** 2);
  let likeFault = 0;
  let likeFaultLoss = 0;
  for (const { g, prior } of ENG_GRID) {
    const like = Math.exp(-0.5 * ((s - g) / sd) ** 2) * prior;
    likeFault += like;
    likeFaultLoss += like * g;
  }
  const den = (1 - ENG_P_FAULT) * like0 + ENG_P_FAULT * likeFault;
  if (!(den > 0)) return { pFault: 0, conditionalLossK: 0, netGainK: -visitCostK };
  const pFault = (ENG_P_FAULT * likeFault) / den;
  const jointLoss = (ENG_P_FAULT * likeFaultLoss) / den; // E[L * 1_fault | s]
  const conditionalLoss = pFault > 0 ? jointLoss / pFault : 0;
  const netGain = pFault * Math.max(conditionalLoss - repairCostK, 0) - visitCostK;
  return { pFault, conditionalLossK: conditionalLoss, netGainK: netGain };
}
