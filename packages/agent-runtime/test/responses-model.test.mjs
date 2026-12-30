import test from 'node:test';
import assert from 'node:assert/strict';
import { createResponsesApiModel } from '../src/responses-model.mjs';

test('uses the configured Responses API endpoint and keeps the API key in the authorization header', async () => {
  let seen;
  const model = createResponsesApiModel({
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'secret-model-key',
    model: 'test-model',
    fetchImpl: async (url, init) => {
      seen = { url: String(url), init, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }] }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
  });
  const result = await model.respond({ instructions: 'test', input: [], tools: [] });
  assert.equal(seen.url, 'https://api.example.test/v1/responses');
  assert.equal(seen.init.headers.authorization, 'Bearer secret-model-key');
  assert.equal(seen.body.store, false);
  assert.equal(seen.body.stream, false);
  assert.equal(result.output[0].content[0].text, 'hello');
});

test('rejects non-HTTPS remote model endpoints and URL-embedded credentials', () => {
  assert.throws(() => createResponsesApiModel({ baseUrl: 'http://api.example.test/v1', apiKey: 'x', model: 'm' }), /HTTPS/);
  assert.throws(() => createResponsesApiModel({ baseUrl: 'https://user:pass@example.test/v1', apiKey: 'x', model: 'm' }), /credentials/);
});

test('allows explicit loopback HTTP for local model providers', async () => {
  const model = createResponsesApiModel({
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: 'local-placeholder',
    model: 'local-model',
    fetchImpl: async () => new Response(JSON.stringify({ output: [] }), { status: 200 })
  });
  assert.equal(typeof model.respond, 'function');
});

test('surfaces bounded provider errors without printing API keys', async () => {
  const model = createResponsesApiModel({
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'do-not-print-this',
    model: 'm',
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Provider failed' } }), { status: 503 })
  });
  await assert.rejects(() => model.respond({}), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.message.includes('do-not-print-this'), false);
    return true;
  });
});
