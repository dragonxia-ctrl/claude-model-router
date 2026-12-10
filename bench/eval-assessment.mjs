#!/usr/bin/env node
/**
 * Offline evaluation report for a trained transition artifact.
 *
 * Usage:
 *   node bench/eval-assessment.mjs [transitions.json] [model.json] [out.md]
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { applyCalibration } from '../src/calibration.mjs';
import {
  auc, brier, calibrationCurve, crossValidate, expectedCalibrationError, logLoss, metrics,
} from './lib.mjs';

function matrix(rows, names) {
  return rows.map(row => names.map(name => {
    const value = Number(row.x?.[name]);
    return Number.isFinite(value) ? value : 0;
  }));
}

function tertiles(y, p) {
  const order = p.map((value, index) => ({ value, y: y[index] })).sort((a, b) => a.value - b.value);
  const size = Math.floor(order.length / 3);
  const groups = [
    ['low', order.slice(0, size)],
    ['mid', order.slice(size, size * 2)],
    ['high', order.slice(size * 2)],
  ];
  return groups.map(([name, rows]) => ({
    name,
    n: rows.length,
    predicted: rows.reduce((sum, row) => sum + row.value, 0) / (rows.length || 1),
    observed: rows.reduce((sum, row) => sum + row.y, 0) / (rows.length || 1),
  }));
}

function decisionCurve(y, p, { extraCost = 6, relapseCost = 10 } = {}) {
  const rows = [];
  for (const threshold of [0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5]) {
    const skipped = p.map((value, index) => (value >= threshold ? index : -1)).filter(index => index >= 0);
    const kept = p.length - skipped.length;
    const avoided = skipped.reduce((sum, index) => sum + p[index], 0);
    const extra = skipped.length * extraCost;
    rows.push({
      threshold,
      probeShare: kept / p.length,
      skipped: skipped.length,
      expectedAvoided: avoided,
      extraRequests: extra,
      breakEvenRelapseCost: avoided > 0 ? extra / avoided : null,
      observedSkipped: skipped.length
        ? skipped.reduce((sum, index) => sum + y[index], 0) / skipped.length
        : null,
    });
  }
  return rows;
}

function decisionValue(row, relapseCost) {
  return row.expectedAvoided * relapseCost - row.extraRequests;
}

export function evaluate({ dataset, model }) {
  const head = model.heads.transition;
  const rows = dataset.checkpoints || [];
  const names = head.features;
  const X = matrix(rows, names);
  const y = rows.map(row => (row.y === 1 ? 1 : 0));
  const tasks = rows.map(row => row.task);
  const lambda = model.metrics.lambda;
  const folds = model.metrics.folds;
  const oofRaw = crossValidate(X, y, tasks, { folds, lambda });
  const p = oofRaw.map(value => applyCalibration(head.calibration, value));
  const m = metrics(y, p);

  const taskRequests = rows.map(row => Math.round(Math.expm1(Number(row.x.task_requests_log) || 0)));
  const longMask = taskRequests.map(value => value >= 100);
  const longRate = y.filter((_, index) => longMask[index]).reduce((s, v) => s + v, 0)
    / Math.max(1, longMask.filter(Boolean).length);
  const shortRate = y.filter((_, index) => !longMask[index]).reduce((s, v) => s + v, 0)
    / Math.max(1, longMask.filter(value => !value).length);
  const heuristic = longMask.map(value => (value ? 1 : 0));

  return {
    n: y.length,
    positives: y.reduce((sum, value) => sum + value, 0),
    metrics: m,
    calibration: calibrationCurve(y, p, 5),
    tertiles: tertiles(y, p),
    curve: decisionCurve(y, p),
    longTask: { threshold: 100, n: longMask.filter(Boolean).length, rate: longRate, shortRate },
    heuristic: {
      auc: auc(y, heuristic),
      brier: brier(y, heuristic),
      ece: expectedCalibrationError(y, heuristic),
      logLoss: logLoss(y, heuristic),
    },
  };
}

export function render(report) {
  const lines = [];
  lines.push('# Transition model — offline evaluation');
  lines.push('');
  lines.push(`Samples: **${report.n}** clean checkpoints, **${report.positives}** future relapses (${(report.positives / report.n * 100).toFixed(1)}%).`);
  lines.push('');
  lines.push('## Out-of-fold metrics');
  lines.push('');
  lines.push('| metric | value |');
  lines.push('|---|---:|');
  lines.push(`| AUC | ${report.metrics.auc === null ? 'n/a' : report.metrics.auc.toFixed(3)} |`);
  lines.push(`| Brier | ${report.metrics.brier.toFixed(3)} |`);
  lines.push(`| Log loss | ${report.metrics.logLoss.toFixed(3)} |`);
  lines.push(`| ECE (10 bins) | ${report.metrics.ece.toFixed(3)} |`);
  lines.push(`| base rate Brier | ${(report.metrics.baseRate * (1 - report.metrics.baseRate)).toFixed(3)} |`);
  lines.push('');
  lines.push('## Calibration');
  lines.push('');
  lines.push('| bin | n | predicted | observed |');
  lines.push('|---|---:|---:|---:|');
  for (const row of report.calibration) {
    lines.push(`| ${row.bin} | ${row.n} | ${row.predicted.toFixed(2)} | ${row.observed.toFixed(2)} |`);
  }
  lines.push('');
  lines.push('## Risk tertiles');
  lines.push('');
  lines.push('| group | n | mean predicted | observed relapse |');
  lines.push('|---|---:|---:|---:|');
  for (const row of report.tertiles) {
    lines.push(`| ${row.name} | ${row.n} | ${row.predicted.toFixed(2)} | ${row.observed.toFixed(2)} |`);
  }
  lines.push('');
  lines.push('## Decision curve (probe only when p(relapse) < threshold)');
  lines.push('');
  lines.push('Assumes one extra clean checkpoint costs 6 Kimi requests and one relapse costs 10 request-equivalents.');
  lines.push('');
  lines.push('| threshold | probe share | skipped | expected avoided | extra requests | break-even relapse cost | observed skipped rate | net value @10 |');
  lines.push('|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const row of report.curve) {
    lines.push(`| ${row.threshold.toFixed(2)} | ${row.probeShare.toFixed(2)} | ${row.skipped} | ${row.expectedAvoided.toFixed(1)} | ${row.extraRequests} | ${row.breakEvenRelapseCost === null ? 'n/a' : row.breakEvenRelapseCost.toFixed(1)} | ${row.observedSkipped === null ? 'n/a' : row.observedSkipped.toFixed(2)} | ${decisionValue(row, 10).toFixed(1)} |`);
  }
  lines.push('');
  lines.push('## Long-task guard (no model)');
  lines.push('');
  lines.push(`Tasks with >= ${report.longTask.threshold} requests: **${report.longTask.n}** samples, observed relapse rate **${report.longTask.rate.toFixed(2)}**.`);
  lines.push(`Shorter tasks: observed relapse rate **${report.longTask.shortRate.toFixed(2)}**.`);
  lines.push(`Heuristic-only AUC: **${report.heuristic.auc === null ? 'n/a' : report.heuristic.auc.toFixed(3)}**, Brier **${report.heuristic.brier.toFixed(3)}**.`);
  lines.push('');
  lines.push('## Reading');
  lines.push('');
  if (report.metrics.auc === null) {
    lines.push('- Not enough class variety to compute AUC.');
  } else if (report.metrics.auc < 0.6) {
    lines.push('- The model does **not** separate future relapse on held-out tasks (AUC < 0.60). Do not enable advisory mode.');
    lines.push('- The likely causes are missing task-level features (`decision.stats` is not persisted), few positive events, and task-key instability.');
  } else {
    lines.push('- The model separates held-out tasks; the next gate is calibration (ECE) and a raise-only A/B test.');
  }
  lines.push('- The long-task guard is a separate rule. At a clean checkpoint, elapsed task length is **not** a reliable predictor of the next relapse: long tasks hold most of the relapse *events* because they have far more checkpoints, not because each checkpoint is individually riskier. `bench/task-length.mjs` shows both views next to each other.');
  return lines.join('\n');
}

function main() {
  const datasetPath = process.argv[2] || 'bench/out/transitions.json';
  const modelPath = process.argv[3] || 'bench/out/transition-model.json';
  const outPath = process.argv[4] || null;
  const dataset = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
  const model = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
  const report = evaluate({ dataset, model });
  const markdown = render(report);
  if (outPath) fs.writeFileSync(outPath, `${markdown}\n`);
  console.log(markdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
