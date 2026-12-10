#!/usr/bin/env node
/**
 * Task-length analysis.
 *
 * Answers two different questions that are easy to conflate:
 *   1. Where do relapses happen? (event distribution over task lengths)
 *   2. Given a clean checkpoint, does task length predict a near-future
 *      relapse? (hazard conditional on the checkpoint)
 *
 * Usage:
 *   node bench/task-length.mjs [telemetryDir] [horizon] [out.md]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const RELAPSE = new Set(['relapse', 'probe_relapsed', 'probation_relapsed']);
const BUCKETS = [
  [1, 1, '1'],
  [2, 5, '2-5'],
  [6, 19, '6-19'],
  [20, 49, '20-49'],
  [50, 99, '50-99'],
  [100, Infinity, '100+'],
];

function expandHome(value) {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function readRecords(directory) {
  const files = fs.readdirSync(directory).filter(name => /^requests-.*\.jsonl$/.test(name)).sort();
  const records = [];
  for (const file of files) {
    for (const line of fs.readFileSync(path.join(directory, file), 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const record = JSON.parse(trimmed);
        if (record.purpose !== 'main' || !record.route || !record.at) continue;
        records.push(record);
      } catch {
        // ignore partial lines
      }
    }
  }
  records.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return records;
}

function bucketOf(length) {
  return BUCKETS.find(([lo, hi]) => length >= lo && length <= hi)[2];
}

function group(records, keyFn) {
  const map = new Map();
  for (const record of records) {
    const key = keyFn(record);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(record);
  }
  for (const series of map.values()) series.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return map;
}

function summarizeSeries(groups) {
  const rows = [];
  for (const [id, series] of groups) {
    const relapses = series.filter(record => RELAPSE.has(record.route?.deescalationOutcome));
    const checkpoints = series
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => record.route?.deescalationCheckpoint && record.route?.deescalationEntryClean === true);
    rows.push({
      id,
      length: series.length,
      relapses: relapses.length,
      anyRelapse: relapses.length > 0 ? 1 : 0,
      checkpoints: checkpoints.length,
      // Checkpoints whose next 20 requests in the same grouping contain a relapse.
      checkpointPositive: checkpoints.filter(({ index }) => relapses.some(record => {
        const relapseIndex = series.indexOf(record);
        return relapseIndex > index && relapseIndex <= index + 20;
      })).length,
      relapseIndices: relapses.map(record => series.indexOf(record)),
    });
  }
  return rows;
}

function table(rows) {
  const out = new Map(BUCKETS.map(([, , label]) => [label, {
    label, tasks: 0, withRelapse: 0, relapses: 0, checkpoints: 0, checkpointPositive: 0, requests: 0,
  }]));
  for (const row of rows) {
    const entry = out.get(bucketOf(row.length));
    entry.tasks += 1;
    entry.requests += row.length;
    entry.withRelapse += row.anyRelapse;
    entry.relapses += row.relapses;
    entry.checkpoints += row.checkpoints;
    entry.checkpointPositive += row.checkpointPositive;
  }
  return [...out.values()].map(entry => ({
    ...entry,
    taskRate: entry.tasks ? entry.withRelapse / entry.tasks : null,
    relapseShare: rowTotal(rows, 'relapses') ? entry.relapses / rowTotal(rows, 'relapses') : null,
    requestShare: rowTotal(rows, 'length') ? entry.requests / rowTotal(rows, 'length') : null,
    checkpointRate: entry.checkpoints ? entry.checkpointPositive / entry.checkpoints : null,
  }));
}

function rowTotal(rows, key) {
  return rows.reduce((sum, row) => sum + row[key], 0);
}

function render(title, rows) {
  const lines = [title, ''];
  lines.push('| task length | tasks | tasks w/ relapse | relapse events | event share | request share | clean checkpoints | checkpoint relapse@20 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const row of table(rows)) {
    lines.push(`| ${row.label} | ${row.tasks} | ${row.withRelapse} (${row.taskRate === null ? 'n/a' : row.taskRate.toFixed(2)}) | ${row.relapses} | ${row.relapseShare === null ? 'n/a' : row.relapseShare.toFixed(2)} | ${row.requestShare === null ? 'n/a' : row.requestShare.toFixed(2)} | ${row.checkpoints} | ${row.checkpointRate === null ? 'n/a' : row.checkpointRate.toFixed(2)} |`);
  }
  lines.push('');
  return lines;
}

export function analyze({ directory }) {
  const records = readRecords(expandHome(directory));
  const byTaskKey = group(records, record => `${record.conversation_key || ''}\0${record.task_key || ''}`);
  const byConversation = group(records, record => String(record.conversation_key || ''));
  return { records: records.length, byTaskKey, byConversation };
}

function main() {
  const directory = process.argv[2] || '~/.claude/model-router/telemetry';
  const outPath = process.argv[3] || null;
  const { records, byTaskKey, byConversation } = analyze({ directory });
  const lines = [
    `# Task length and relapse`,
    '',
    `Records: ${records}. Two groupings are shown because \`task_key\` is not stable across a long conversation.`,
    '',
    ...render('## Grouping A: conversation_key + task_key', summarizeSeries(byTaskKey)),
    ...render('## Grouping B: conversation_key only', summarizeSeries(byConversation)),
    '## Reading',
    '',
    '- The event share column says where relapses happen; the checkpoint column says whether a long task is more likely to relapse soon after a clean checkpoint.',
    '- Delaying a probe is only justified by the second column, not the first.',
  ];
  const markdown = lines.join('\n');
  if (outPath) fs.writeFileSync(outPath, `${markdown}\n`);
  console.log(markdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
