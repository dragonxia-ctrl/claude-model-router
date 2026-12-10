/**
 * Probability calibration for the assessment heads.
 *
 * The artifact carries one of:
 *   { "type": "identity" }
 *   { "type": "platt", "a": number, "b": number }
 *   { "type": "isotonic", "points": [[x, y], ...] }
 *
 * Calibration is applied after the logistic head. `lcb` / `ucb` are calibrated
 * separately so a monotone map keeps their ordering.
 */

export const EPSILON = 1e-6;

export function sigmoid(value) {
  const z = Math.max(-40, Math.min(40, Number(value) || 0));
  return 1 / (1 + Math.exp(-z));
}

export function logit(probability) {
  const p = Math.min(1 - EPSILON, Math.max(EPSILON, Number(probability) || 0));
  return Math.log(p / (1 - p));
}

export function clampProbability(value) {
  return Math.min(1, Math.max(0, Number(value) || 0));
}

export function validateCalibration(calibration) {
  if (calibration === undefined || calibration === null) return { type: 'identity' };
  if (typeof calibration !== 'object' || Array.isArray(calibration)) {
    throw new Error('calibration must be an object');
  }
  const type = calibration.type || 'identity';
  if (type === 'identity') return { type };
  if (type === 'platt') {
    if (!Number.isFinite(Number(calibration.a)) || !Number.isFinite(Number(calibration.b))) {
      throw new Error('platt calibration requires finite a and b');
    }
    return { type, a: Number(calibration.a), b: Number(calibration.b) };
  }
  if (type === 'isotonic') {
    if (!Array.isArray(calibration.points) || calibration.points.length < 2) {
      throw new Error('isotonic calibration requires at least two points');
    }
    let previousX = -Infinity;
    const points = calibration.points.map(point => {
      if (!Array.isArray(point) || point.length !== 2) throw new Error('isotonic points must be [x, y]');
      const x = clampProbability(point[0]);
      const y = clampProbability(point[1]);
      if (x < previousX) throw new Error('isotonic points must be sorted by x');
      previousX = x;
      return [x, y];
    });
    return { type, points };
  }
  throw new Error(`unknown calibration type: ${type}`);
}

export function applyCalibration(calibration, probability) {
  const p = clampProbability(probability);
  if (!calibration || calibration.type === 'identity') return p;
  if (calibration.type === 'platt') {
    return sigmoid(calibration.a * logit(p) + calibration.b);
  }
  if (calibration.type === 'isotonic') {
    const points = calibration.points;
    if (p <= points[0][0]) return points[0][1];
    if (p >= points[points.length - 1][0]) return points[points.length - 1][1];
    for (let index = 1; index < points.length; index += 1) {
      const [x1, y1] = points[index];
      const [x0, y0] = points[index - 1];
      if (p <= x1) {
        const span = x1 - x0;
        return span <= 0 ? y1 : y0 + ((y1 - y0) * (p - x0)) / span;
      }
    }
    return points[points.length - 1][1];
  }
  return p;
}
