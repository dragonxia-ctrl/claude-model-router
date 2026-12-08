import { randomUUID } from 'node:crypto';
import { call, preview, clientConfig, assertModel, textOf } from './lib/live-client.mjs';
import { rolesFor } from '../src/roles.mjs';

if (!process.argv.includes('--yes') && process.env.CLAUDE_ROUTER_LIVE_TESTS !== '1') {
  console.error('Refusing to spend real API tokens. Re-run with --yes or set CLAUDE_ROUTER_LIVE_TESTS=1.');
  process.exit(2);
}

const config = clientConfig();
const roles = rolesFor(config);
const provider = role => config.providers[roles[role]];
const runId = randomUUID();
const results = [];
const pass = (name, detail = '') => {
  results.push({ name, ok: true });
  console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
};
const user = content => [{ role: 'user', content }];
const request = (body, options = {}) => call(body, { ...options, config });
const previewRequest = (body, options = {}) => preview(body, { ...options, config });
const expectProvider = (message, name, label) => {
  if (message.router?.provider !== name) throw new Error(`${label}: expected provider ${name}, got ${message.router?.provider}`);
};

const fallback = provider('default');
const escalation = provider('escalation');
const auxiliary = provider('auxiliary');

const defaultReply = await request({ model: fallback.model, messages: user('Reply with exactly DEFAULT_OK.') });
assertModel(defaultReply, fallback.model);
expectProvider(defaultReply, roles.default, 'explicit default selection');
pass('Default provider real API and explicit selection', `${roles.default}, ${fallback.model}`);

const escalationReply = await request({ model: escalation.model, messages: user('Reply with exactly ESCALATION_OK.') });
assertModel(escalationReply, escalation.model);
expectProvider(escalationReply, roles.escalation, 'explicit escalation selection');
pass('Escalation provider real API and explicit selection', `${roles.escalation}, ${escalation.model}`);

if (roles.auxiliary !== roles.default) {
  // The auto-mode classifier shape. Without the quirk fix an endpoint that
  // rejects `thinking: disabled` answers 400 here.
  const side = await request({ model: 'claude-sonnet-5', thinking: { type: 'disabled' }, messages: user('Reply with exactly AUX_OK.') });
  expectProvider(side, roles.auxiliary, 'side query');
  if (side.router?.source !== 'auxiliary') throw new Error(`Side query source was ${side.router?.source}`);
  pass('Side query reaches the auxiliary model with thinking disabled', `${roles.auxiliary}, ${auxiliary.model}`);
}

const streamed = await request({ model: 'auto', messages: user('Reply with exactly STREAM_OK.') }, { stream: true, query: '?beta=true' });
expectProvider(streamed, roles.default, 'automatic routing');
pass('Automatic default routing, streaming, and query compatibility');

const previewResult = await previewRequest({ model: 'auto', messages: user('分析一个中等规模 Python 项目里的依赖注入和配置加载逻辑，找出循环依赖、重复初始化和难以测试的耦合点，并给出分步重构建议。') });
if (previewResult.role !== 'default') throw new Error(`Preview escalated without evidence: ${JSON.stringify(previewResult)}`);
pass('Preview endpoint routes an ordinary task to the default provider', `${previewResult.provider}, ${previewResult.model}`);

const tool = {
  name: 'get_time',
  description: 'Get the current UTC time for a city.',
  input_schema: {
    type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false,
  },
};
const toolPrompt = 'Call get_time exactly once for Paris. After receiving the tool result, reply with the returned time only. Do not answer directly before calling.';

async function toolRoundTrip(model, label) {
  const metadata = { user_id: `router-live-tool-${label}-${runId}` };
  const toolCall = await request({
    model, metadata, tools: [tool], tool_choice: { type: 'auto' }, messages: user(toolPrompt),
  }, { query: '?beta=true' });
  const invocation = (toolCall.content || []).find(block => block.type === 'tool_use' && block.name === 'get_time');
  if (!invocation) throw new Error(`${label} did not call get_time: ${JSON.stringify(toolCall.content)}`);
  pass(`${label} tool_use generation`);
  const answer = await request({
    model, metadata, tools: [tool], tool_choice: { type: 'auto' },
    messages: [
      ...user(toolPrompt),
      { role: 'assistant', content: toolCall.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: invocation.id, content: '{"time":"12:00 UTC"}' }] },
    ],
  });
  if (!textOf(answer).includes('12:00')) throw new Error(`${label} tool result was not preserved: ${textOf(answer)}`);
  pass(`${label} tool result round-trip`);
  // The final answer is a plain assistant turn, safe to replay on its own.
  return answer;
}

const defaultAnswer = await toolRoundTrip(fallback.model, 'default');
await toolRoundTrip(escalation.model, 'escalation');

if (Number.isFinite(fallback.maxOutput)) {
  // A request the default provider cannot serve escalates, and the next task
  // in the same conversation comes back with the context sanitized.
  const metadata = { user_id: `router-live-hard-${runId}` };
  // A side-query shape (non-streaming, no tools) that asks for more output
  // than the default provider can produce still escalates.
  const oversized = await request({
    model: 'auto', max_tokens: fallback.maxOutput + 1_000,
    messages: user('Reply with exactly OVERSIZED_OK.'),
  });
  assertModel(oversized, escalation.model);
  pass('An oversized side query escalates instead of going auxiliary', `${roles.escalation}, ${escalation.model}`);

  // A tool-bearing turn is main work whether or not it streams.
  const hard = await request({
    model: 'auto', metadata, max_tokens: fallback.maxOutput + 1_000, tools: [tool],
    messages: user('Reply with exactly HARD_OK.'),
  });
  assertModel(hard, escalation.model);
  if (hard.router?.source !== 'evidence') throw new Error(`Hard capability source was ${hard.router?.source}`);
  pass('Hard capability escalates to the escalation provider', `${roles.escalation}, ${escalation.model}`);

  const switched = await request({
    model: 'auto', metadata, tools: [tool],
    messages: [
      ...user('Reply with exactly HARD_OK.'),
      { role: 'assistant', content: hard.content },
      ...user('新任务：只回答 2+2 等于几。'),
    ],
  });
  assertModel(switched, fallback.model);
  pass('Escalation to default switch with sanitized context', `${roles.default}, ${fallback.model}`);
} else {
  console.log('SKIP hard-capability escalation: providers.default.maxOutput is not configured');
}

// The default provider's thinking blocks must survive a replay to itself.
const replayMetadata = { user_id: `router-live-replay-${runId}` };
const replay = await request({
  model: fallback.model, metadata: replayMetadata,
  messages: [
    ...user('Reply with exactly REPLAY_OK.'),
    { role: 'assistant', content: defaultAnswer.content },
    ...user('只回答 2+2 等于几。'),
  ],
});
if (!textOf(replay).includes('4')) throw new Error(`Replay answer was: ${textOf(replay)}`);
pass('Default provider replays its own tool context');

await request({ model: escalation.model, messages: user('Reply with exactly ESCALATION_STREAM_OK.') }, { stream: true, query: '?beta=true' });
pass('Escalation provider streaming and query compatibility');

console.log(JSON.stringify({ ok: true, verified: results.length }));
