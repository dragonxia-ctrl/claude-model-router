#!/usr/bin/env node
/**
 * Build labelled transition samples from router telemetry JSONL.
 *
 * Usage:
 *   node bench/transitions.mjs [telemetryDir] [outFile] [horizon]
 *
 * Defaults to ~/.claude/model-router/telemetry and bench/out/transitions.json.
 * The output contains no task text: only pseudonymous task ids and numeric
 * features from src/features.mjs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildTransitionFeatures } from '../src/features.mjs';

const RELAPSE = new Set(['relapse', 'probe_relapsed', 'probation_relapsed']);
const PROBE_FAIL = new Set(['probe_failed', 'probe_unavailable', 'probe_invalid_request']);

function expandHome(value) {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function readRecords(directory) {
  const files = fs.readdirSync(directory).filter(name => /^requests-.*\.jsonl$/.test(name)).sort();
  const records = [];
  for (const file of files) {
    const lines = fs.readFileSync(path.join(directory, file), 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const record = JSON.parse(trimmed);
        if (record.purpose !== 'main') continue;
        if (!record.route) continue;
        records.push(record);
      } catch {
        // A partial line from a crash is not evidence.
      }
    }
  }
  records.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return records;
}

function stateFromRoute(route, index) {
  return {
    attempts: route.attempts || 0,
    probeSuccesses: route.probeSuccesses || 0,
    cleanStreak: route.deescalationCleanStreak || 0,
    relapseStreak: route.relapseStreak || 0,
    probation: route.probation === true,
    probationClean: route.probationClean || 0,
    availabilityFailures: route.availabilityFailures || 0,
    chronic: route.deescalationChronic === true,
    taskRequests: route.taskRequests || index + 1,
  };
}

function sampleAt(records, index, taskId) {
  const route = records[index].route || {};
  const features = buildTransitionFeatures({
    state: stateFromRoute(route, index),
    recovery: null,
    decision: { source: route.source, hardCapability: false },
    checkpointKind: route.deescalationCheckpoint,
    entryClean: route.deescalationEntryClean === true,
    entryBlockers: route.deescalationBlockers || [],
    taskRequests: route.taskRequests || index + 1,
  });
  return { task: taskId, x: features.values };
}

export function buildTransitions({ directory, horizon = 20 } = {}) {
  const records = readRecords(expandHome(directory));
  const byTask = new Map();
  for (const record of records) {
    const key = `${record.conversation_key || ''}\0${record.task_key || ''}`;
    if (!byTask.has(key)) byTask.set(key, []);
    byTask.get(key).push(record);
  }

  const checkpoints = [];
  const probes = [];
  for (const [taskId, series] of byTask) {
    series.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const relapseIndices = series
      .map((record, index) => (RELAPSE.has(record.route?.deescalationOutcome) ? index : -1))
      .filter(index => index >= 0);

    for (let index = 0; index < series.length; index += 1) {
      const route = series[index].route || {};
      if (route.deescalationCheckpoint && route.deescalationEntryClean === true) {
        const label = relapseIndices.some(relapseIndex => relapseIndex > index && relapseIndex <= index + horizon) ? 1 : 0;
        checkpoints.push({ ...sampleAt(series, index, taskId), y: label });
      }
      if (route.deescalationOutcome === 'probe_started') {
        let label = null;
        for (let look = index + 1; look <= Math.min(series.length - 1, index + 6); look += 1) {
          const outcome = series[look].route?.deescalationOutcome;
          if (outcome === 'probe_succeeded') { label = 1; break; }
          if (PROBE_FAIL.has(outcome) || RELAPSE.has(outcome)) { label = 0; break; }
        }
        if (label !== null) probes.push({ ...sampleAt(series, index, taskId), y: label });
      }
    }
  }

  return {
    meta: {
      generatedAt: new Date().toISOString(),
      source: expandHome(directory),
      horizon,
      records: records.length,
      tasks: byTask.size,
      checkpoints: checkpoints.length,
      checkpointPositives: checkpoints.reduce((sum, row) => sum + row.y, 0),
      probes: probes.length,
      probeSuccesses: probes.reduce((sum, row) => sum + row.y, 0),
    },
    checkpoints,
    probes,
  };
}

function main() {
  const directory = process.argv[2] || '~/.claude/model-router/telemetry';
  const outFile = process.argv[3] || 'bench/out/transitions.json';
  const horizon = Number(process.argv[4]) || 20;
  const dataset = buildTransitions({ directory, horizon });
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(dataset));
  const { meta } = dataset;
  console.log(JSON.stringify(meta, null, 2));
  console.log(`wrote ${outFile}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
