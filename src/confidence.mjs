import { semanticEntropy } from '../src/entropy.mjs';
import { classifySemantically } from '../src/semantic.mjs';

/**
 * Evaluate task confidence via semantic triage + plan entropy.
 * Only called for ambiguous tasks (no hard capability, no explicit override).
 */
export async function assessTaskConfidence({ taskText, config, fetchImpl }) {
  // 1. semantic triage returns provider, confidence, category
  const triage = await classifySemantically({ text: taskText, config, fetchImpl });
  // 2. plan samples (3 short samples for entropy)
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const response = await fetchImpl(`${config.providers.deepseek.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.providers.deepseek.apiKey}`,
        'x-api-key': config.providers.deepseek.apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: config.providers.deepseek.model,
        max_tokens: 128,
        thinking: { type: 'disabled' },
        system: 'Give a 3-step plan for this coding task. Be concise.',
        messages: [{ role: 'user', content: taskText.slice(0, 2000) }],
        stream: false,
        temperature: 0.8,
      }),
    });
    const data = await response.json();
    const text = (data.content || []).find(b => b.type === 'text')?.text || '';
    samples.push(text);
  }
  const entropy = semanticEntropy(samples);
  return { triage, entropy, samples };
}
