#!/usr/bin/env node
/**
 * Train the transition head and write a runtime artifact.
 *
 * Usage:
 *   node bench/train-assessment.mjs [transitions.json] [outModel.json] [lambda]
 *
 * The model is intentionally small and interpretable: L2 logistic regression
 * with a full coefficient covariance for the interval used by the policy.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TRANSITION_FEATURES } from '../src/features.mjs';
import { MODEL_SCHEMA } from '../src/model-registry.mjs';
import { applyCalibration } from '../src/calibration.mjs';
import {
  crossValidate, fitLogistic, fitPlatt, metrics, standardize,
} from './lib.mjs';

function buildMatrix(rows, names) {
  return rows.map(row => names.map(name => {
    const value = Number(row.x?.[name]);
    return Number.isFinite(value) ? value : 0;
  }));
}

export function trainTransition({ dataset, lambda = 2, folds = 5 } = {}) {
  const rows = dataset.checkpoints || [];
  if (rows.length < 10) throw new Error(`need at least 10 checkpoints, got ${rows.length}`);
  const names = [...TRANSITION_FEATURES];
  const X = buildMatrix(rows, names);
  const y = rows.map(row => (row.y === 1 ? 1 : 0));
  const tasks = rows.map(row => row.task);

  const oof = crossValidate(X, y, tasks, { folds, lambda });
  const raw = metrics(y, oof);
  const platt = fitPlatt(y, oof);
  const calibrated = oof.map(value => applyCalibration(platt, value));
  const calibratedMetrics = metrics(y, calibrated);

  const { mean, std, Z } = standardize(X);
  const model = fitLogistic(Z, y, { lambda });
  const cov = model.cov
    ? model.cov.slice(1).map(row => row.slice(1))
    : null;

  const head = {
    features: names,
    coef: model.coef.map(value => Math.round(value * 1e6) / 1e6),
    intercept: Math.round(model.intercept * 1e6) / 1e6,
    mean: mean.map(value => Math.round(value * 1e6) / 1e6),
    std: std.map(value => Math.round(value * 1e6) / 1e6),
    cov: cov ? cov.map(row => row.map(value => Math.round(value * 1e9) / 1e9)) : null,
    calibration: platt,
  };

  const version = `transition-${new Date().toISOString().slice(0, 10)}.1`;
  return {
    schema: MODEL_SCHEMA,
    version,
    trainedAt: new Date().toISOString(),
    kind: 'transition',
    horizonRequests: dataset.meta?.horizon ?? 20,
    heads: { transition: head },
    metrics: {
      ...raw,
      calibrated: calibratedMetrics,
      lambda,
      folds,
    },
    dataset: dataset.meta || null,
  };
}

function formatMetrics(title, value) {
  return `${title}: n=${value.n} pos=${value.positives} rate=${value.baseRate.toFixed(3)} `
    + `AUC=${value.auc === null ? 'n/a' : value.auc.toFixed(3)} `
    + `Brier=${value.brier.toFixed(3)} LogLoss=${value.logLoss.toFixed(3)} ECE=${value.ece.toFixed(3)}`;
}

export function report(model) {
  const lines = [];
  lines.push(`model ${model.version} (lambda=${model.metrics.lambda}, folds=${model.metrics.folds})`);
  lines.push(formatMetrics('raw OOF', model.metrics));
  lines.push(formatMetrics('calibrated OOF', model.metrics.calibrated));
  if (model.metrics.auc !== null) {
    lines.push(`AUC delta after calibration: ${(model.metrics.calibrated.auc - model.metrics.auc).toFixed(3)}`);
  }
  const head = model.heads.transition;
  const ranked = head.features
    .map((name, index) => ({ name, coef: head.coef[index] }))
    .sort((a, b) => Math.abs(b.coef) - Math.abs(a.coef))
    .slice(0, 8);
  lines.push('top standardized coefficients:');
  for (const item of ranked) lines.push(`  ${item.name.padEnd(22)} ${item.coef >= 0 ? '+' : ''}${item.coef.toFixed(3)}`);
  return lines.join('\n');
}

function main() {
  const input = process.argv[2] || 'bench/out/transitions.json';
  const output = process.argv[3] || 'bench/out/transition-model.json';
  const lambda = Number(process.argv[4]) || 2;
  const dataset = JSON.parse(fs.readFileSync(input, 'utf8'));
  const model = trainTransition({ dataset, lambda });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(model, null, 2));
  console.log(report(model));
  console.log(`wrote ${output}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
