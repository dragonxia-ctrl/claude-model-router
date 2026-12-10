/**
 * Dependency-free logistic regression and evaluation helpers for the offline
 * assessment pipeline. Runtime inference lives in src/; this file is only used
 * by bench/ and never imported by the router.
 */

export const EPS = 1e-12;

export function sigmoid(z) {
  const value = Math.max(-40, Math.min(40, Number(z) || 0));
  return 1 / (1 + Math.exp(-value));
}

export function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

/** Gaussian elimination with partial pivoting. Returns null if singular. */
export function solve(matrix, vector) {
  const n = matrix.length;
  const a = matrix.map((row, i) => [...row, vector[i]]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < EPS) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    const divisor = a[col][col];
    for (let j = col; j <= n; j += 1) a[col][j] /= divisor;
    for (let row = 0; row < n; row += 1) {
      if (row === col) continue;
      const factor = a[row][col];
      if (!factor) continue;
      for (let j = col; j <= n; j += 1) a[row][j] -= factor * a[col][j];
    }
  }
  return a.map(row => row[n]);
}

export function invert(matrix) {
  const n = matrix.length;
  const columns = [];
  for (let col = 0; col < n; col += 1) {
    const unit = new Array(n).fill(0);
    unit[col] = 1;
    const solution = solve(matrix, unit);
    if (!solution) return null;
    columns.push(solution);
  }
  return Array.from({ length: n }, (_, row) => columns.map(column => column[row]));
}

/**
 * L2-regularized logistic regression fit by IRLS (Newton-Raphson).
 * The intercept is never regularized.
 */
export function fitLogistic(X, y, { lambda = 2, maxIter = 100, tol = 1e-7 } = {}) {
  const n = X.length;
  const p = X[0]?.length || 0;
  const design = X.map(row => [1, ...row]);
  let beta = new Array(p + 1).fill(0);
  let hessian = null;

  for (let iteration = 0; iteration < maxIter; iteration += 1) {
    const probability = design.map(row => sigmoid(dot(row, beta)));
    const gradient = new Array(p + 1).fill(0);
    for (let i = 0; i < n; i += 1) {
      const residual = probability[i] - y[i];
      for (let j = 0; j <= p; j += 1) gradient[j] += design[i][j] * residual;
    }
    for (let j = 1; j <= p; j += 1) gradient[j] += lambda * beta[j];

    hessian = Array.from({ length: p + 1 }, () => new Array(p + 1).fill(0));
    for (let i = 0; i < n; i += 1) {
      const weight = Math.max(1e-6, probability[i] * (1 - probability[i]));
      for (let a = 0; a <= p; a += 1) {
        for (let b = 0; b <= p; b += 1) {
          hessian[a][b] += design[i][a] * weight * design[i][b];
        }
      }
    }
    for (let j = 1; j <= p; j += 1) hessian[j][j] += lambda;

    const delta = solve(hessian, gradient);
    if (!delta) break;
    for (let j = 0; j <= p; j += 1) beta[j] -= delta[j];
    if (Math.max(...delta.map(Math.abs)) < tol) break;
  }

  const cov = hessian ? invert(hessian) : null;
  return {
    intercept: beta[0],
    coef: beta.slice(1),
    cov,
    iterations: maxIter,
  };
}

export function standardize(X) {
  const p = X[0]?.length || 0;
  const mean = new Array(p).fill(0);
  const std = new Array(p).fill(0);
  const n = X.length || 1;
  for (const row of X) for (let j = 0; j < p; j += 1) mean[j] += row[j];
  for (let j = 0; j < p; j += 1) mean[j] /= n;
  for (const row of X) for (let j = 0; j < p; j += 1) std[j] += (row[j] - mean[j]) ** 2;
  for (let j = 0; j < p; j += 1) std[j] = Math.sqrt(std[j] / n) || 1;
  return { mean, std, Z: X.map(row => row.map((value, j) => (value - mean[j]) / std[j])) };
}

/** Mann-Whitney AUC with average ranks for ties. */
export function auc(y, p) {
  const pairs = y.map((label, index) => ({ label, score: p[index] }))
    .sort((a, b) => a.score - b.score);
  let rank = 1;
  let positiveRankSum = 0;
  let positives = 0;
  for (let i = 0; i < pairs.length;) {
    let j = i;
    while (j < pairs.length && pairs[j].score === pairs[i].score) j += 1;
    const averageRank = (rank + (rank + (j - i) - 1)) / 2;
    for (let k = i; k < j; k += 1) {
      if (pairs[k].label === 1) positiveRankSum += averageRank;
    }
    rank += j - i;
    i = j;
  }
  for (const label of y) if (label === 1) positives += 1;
  const negatives = y.length - positives;
  if (!positives || !negatives) return null;
  return (positiveRankSum - (positives * (positives + 1)) / 2) / (positives * negatives);
}

export function brier(y, p) {
  return y.reduce((sum, label, index) => sum + (label - p[index]) ** 2, 0) / (y.length || 1);
}

export function logLoss(y, p) {
  return -y.reduce((sum, label, index) => {
    const q = Math.min(1 - 1e-12, Math.max(1e-12, p[index]));
    return sum + (label ? Math.log(q) : Math.log(1 - q));
  }, 0) / (y.length || 1);
}

export function expectedCalibrationError(y, p, bins = 10) {
  const edges = Array.from({ length: bins + 1 }, (_, i) => i / bins);
  let total = 0;
  for (let b = 0; b < bins; b += 1) {
    const indices = [];
    for (let i = 0; i < p.length; i += 1) {
      if (p[i] >= edges[b] && (b === bins - 1 ? p[i] <= edges[b + 1] : p[i] < edges[b + 1])) indices.push(i);
    }
    if (!indices.length) continue;
    const avgP = indices.reduce((s, i) => s + p[i], 0) / indices.length;
    const avgY = indices.reduce((s, i) => s + y[i], 0) / indices.length;
    total += (indices.length / p.length) * Math.abs(avgP - avgY);
  }
  return total;
}

export function calibrationCurve(y, p, bins = 5) {
  const edges = Array.from({ length: bins + 1 }, (_, i) => i / bins);
  const rows = [];
  for (let b = 0; b < bins; b += 1) {
    const indices = [];
    for (let i = 0; i < p.length; i += 1) {
      if (p[i] >= edges[b] && (b === bins - 1 ? p[i] <= edges[b + 1] : p[i] < edges[b + 1])) indices.push(i);
    }
    if (!indices.length) continue;
    rows.push({
      bin: `${edges[b].toFixed(1)}-${edges[b + 1].toFixed(1)}`,
      n: indices.length,
      predicted: indices.reduce((s, i) => s + p[i], 0) / indices.length,
      observed: indices.reduce((s, i) => s + y[i], 0) / indices.length,
    });
  }
  return rows;
}

function hashString(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Stable task-level folds: every sample from one task lands in one fold. */
export function groupFolds(tasks, folds = 5) {
  const unique = [...new Set(tasks)];
  const mapping = new Map(unique.map(task => [task, hashString(task) % folds]));
  return tasks.map(task => mapping.get(task));
}

export function crossValidate(X, y, tasks, { folds = 5, lambda = 2 } = {}) {
  const assignments = groupFolds(tasks, folds);
  const predictions = new Array(y.length).fill(null);
  for (let fold = 0; fold < folds; fold += 1) {
    const trainIndices = assignments.map((value, index) => (value === fold ? -1 : index)).filter(index => index >= 0);
    const testIndices = assignments.map((value, index) => (value === fold ? index : -1)).filter(index => index >= 0);
    if (!trainIndices.length || !testIndices.length) continue;
    if (!trainIndices.some(index => y[index] === 1)) {
      for (const index of testIndices) predictions[index] = 0.5;
      continue;
    }
    const { mean, std, Z } = standardize(trainIndices.map(index => X[index]));
    const model = fitLogistic(Z, trainIndices.map(index => y[index]), { lambda });
    for (const index of testIndices) {
      const z = X[index].map((value, j) => (value - mean[j]) / std[j]);
      predictions[index] = sigmoid(model.intercept + dot(model.coef, z));
    }
  }
  return predictions;
}

export function metrics(y, p) {
  return {
    n: y.length,
    positives: y.reduce((sum, label) => sum + label, 0),
    baseRate: y.length ? y.reduce((sum, label) => sum + label, 0) / y.length : 0,
    auc: auc(y, p),
    brier: brier(y, p),
    logLoss: logLoss(y, p),
    ece: expectedCalibrationError(y, p),
  };
}

/** Fit Platt scaling on out-of-fold predictions: y ~ sigmoid(a * logit(p) + b). */
export function fitPlatt(y, p) {
  const x = p.map(value => {
    const q = Math.min(1 - 1e-6, Math.max(1e-6, value));
    return [Math.log(q / (1 - q))];
  });
  if (!x.length || y.every(label => label === y[0])) return { type: 'identity' };
  const { mean, std, Z } = standardize(x);
  const model = fitLogistic(Z, y, { lambda: 1e-6 });
  return {
    type: 'platt',
    a: model.coef[0] / (std[0] || 1),
    b: model.intercept - (model.coef[0] * mean[0]) / (std[0] || 1),
  };
}
