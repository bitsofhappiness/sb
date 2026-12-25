import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VertexLlmClient } from '../../packages/platform/server/agent/llmClient';

describe('VertexLlmClient retry with backoff', () => {
  it('retries transient 503 responses and succeeds', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: { code: 503, message: 'High demand' } }),
          { status: 503, headers: { 'retry-after': '0.01' } }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Recovered!' }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const client = new VertexLlmClient({
        apiKey: 'AIzaTestKeyForUnitTestOnly123456',
        minCallGapMs: 0,
      });
      const reply = await client.generateText([{ role: 'user', content: 'Hello' }]);
      assert.equal(reply, 'Recovered!');
      assert.equal(calls, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
