import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTelemetry } from '../src/telemetry.mjs';

test('telemetry v2 episode fields', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-test-'));
  const telemetry = createTelemetry({ persist: true, directory: dir });
  telemetry.recordRequest({
    at: new Date().toISOString(),
    requestId: 'test-1',
    provider: 'deepseek',
    model: 'ds',
    purpose: 'main',
    outcome: 'success',
    conversationKey: 'conv1',
    taskKey: 'task1',
    route: {
      selectedProvider: 'deepseek',
      source: 'assessment',
      taskRequests: 5,
      episodeId: 'ep1',
      assessment: { mode: 'shadow', pRelapse: 0.2 },
    },
  });
  await telemetry.close();
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
  const data = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8').split('\n')[0]);
  assert.match(data.episode_id, /^[a-f0-9]{32}$/);
  assert.notEqual(data.episode_id, 'ep1');
  assert.equal(data.step, 5);
  assert.ok(data.assessment);
});
