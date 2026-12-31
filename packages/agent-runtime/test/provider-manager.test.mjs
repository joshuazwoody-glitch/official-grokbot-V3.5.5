import test from 'node:test';
import assert from 'node:assert/strict';
import { createProviderManagerModel } from '../src/provider-manager.mjs';

const TOOL = {
  name: 'grokbot_workspace_read',
  description: 'Read a workspace file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
};
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json', ...headers }
});

function model(options = {}) {
  return createProviderManagerModel({ env: {}, ...options });
}

test('registers all ten provider IDs without exposing environment credentials', () => {
  const configured = {
    openai: { models: [] }, anthropic: { models: [] }, google: { models: [] },
    xai: { models: [] }, openrouter: { models: [] }, groq: { models: [] },
    cerebras: { models: [] }, nvidia: { models: [] }, mistral: { models: [] }, ollama: { models: [] }
  };
  const manager = model({
    providers: configured,
    env: {
      OPENAI_API_KEY: 'openai-secret', ANTHROPIC_API_KEY: 'anthropic-secret',
      GEMINI_API_KEY: 'gemini-secret', XAI_API_KEY: 'xai-secret',
      OPENROUTER_API_KEY: 'router-secret', GROQ_API_KEY: 'groq-secret',
      CEREBRAS_API_KEY: 'cerebras-secret', NVIDIA_API_KEY: 'nvidia-secret',
      MISTRAL_API_KEY: 'mistral-secret'
    }
  });
  const providers = manager.listProviders();
  assert.deepEqual(new Set(providers.map((item) => item.id)), new Set(Object.keys(configured)));
  assert.equal(providers.find((item) => item.id === 'ollama').configured, true);
  for (const secret of [
    'openai-secret', 'anthropic-secret', 'gemini-secret', 'xai-secret',
    'router-secret', 'groq-secret', 'cerebras-secret', 'nvidia-secret', 'mistral-secret'
  ]) assert.ok(!JSON.stringify(providers).includes(secret));
});

test('routes each OpenAI-compatible provider to its configured endpoint with provider-specific credentials', async () => {
  const cases = [
    ['openai', 'https://api.openai.com/v1/chat/completions', 'OPENAI_API_KEY'],
    ['google', 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', 'GEMINI_API_KEY'],
    ['xai', 'https://api.x.ai/v1/chat/completions', 'XAI_API_KEY'],
    ['openrouter', 'https://openrouter.ai/api/v1/chat/completions', 'OPENROUTER_API_KEY'],
    ['groq', 'https://api.groq.com/openai/v1/chat/completions', 'GROQ_API_KEY'],
    ['cerebras', 'https://api.cerebras.ai/v1/chat/completions', 'CEREBRAS_API_KEY'],
    ['nvidia', 'https://integrate.api.nvidia.com/v1/chat/completions', 'NVIDIA_API_KEY'],
    ['mistral', 'https://api.mistral.ai/v1/chat/completions', 'MISTRAL_API_KEY']
  ];
  for (const [provider, expectedUrl, envKey] of cases) {
    let seen;
    const manager = model({
      env: { [envKey]: 'test-secret-' + provider },
      defaultModel: provider + '/unit-model',
      providers: {
        [provider]: { models: [{
          id: 'unit-model', contextWindow: 8192, maxOutputTokens: 777,
          capabilities: { tools: true, vision: false, streaming: false }
        }] }
      },
      fetchImpl: async (url, init) => {
        seen = { url: String(url), init, body: JSON.parse(init.body) };
        return json({
          choices: [{ message: { content: 'reply-' + provider } }],
          usage: { prompt_tokens: 7, completion_tokens: 3 }
        });
      }
    });
    const result = await manager.respond({ tools: [TOOL] });
    assert.equal(seen.url, expectedUrl, provider);
    assert.equal(seen.init.headers.authorization, 'Bearer test-secret-' + provider, provider);
    assert.equal(seen.body.model, 'unit-model');
    assert.equal(seen.body.max_tokens, 777);
    assert.equal(result.output[0].content[0].text, 'reply-' + provider);
    if (provider === 'openrouter') {
      assert.equal(seen.init.headers['X-Title'], 'GrokBot');
      assert.ok(seen.init.headers['HTTP-Referer']);
    }
  }
});

test('routes Anthropic through Messages API and maps tool-use responses', async () => {
  let seen;
  const manager = model({
    env: { ANTHROPIC_API_KEY: 'anthropic-test-secret' },
    defaultModel: 'anthropic/claude-test',
    providers: {
      anthropic: { models: [{
        id: 'claude-test', contextWindow: 100000, capabilities: { tools: true }
      }] }
    },
    fetchImpl: async (url, init) => {
      seen = { url: String(url), init, body: JSON.parse(init.body) };
      return json({
        content: [
          { type: 'text', text: 'I will inspect the requested file.' },
          { type: 'tool_use', id: 'tool-call-1', name: TOOL.name, input: { path: 'README.md' } }
        ],
        usage: { input_tokens: 40, output_tokens: 12 },
        stop_reason: 'tool_use'
      });
    }
  });
  const result = await manager.respond({ input: [{ role: 'user', content: 'Read README.' }], tools: [TOOL] });
  assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen.init.headers['x-api-key'], 'anthropic-test-secret');
  assert.equal(seen.init.headers['anthropic-version'], '2023-06-01');
  assert.equal(seen.body.tools[0].name, TOOL.name);
  assert.equal(result.output[1].call_id, 'tool-call-1');
  assert.deepEqual(JSON.parse(result.output[1].arguments), { path: 'README.md' });
  assert.equal(result.usage.totalTokens, 52);
});

test('Ollama is keyless, loopback-only by default and health-checks /api/tags', async () => {
  const seen = [];
  const manager = model({
    defaultModel: 'ollama/qwen3:8b',
    providers: {
      ollama: { models: [{ id: 'qwen3:8b', contextWindow: 32768, capabilities: { tools: true } }] }
    },
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return init.method === 'GET'
        ? json({ models: [{ name: 'qwen3:8b' }] })
        : json({ choices: [{ message: { content: 'local response' } }] });
    }
  });
  const result = await manager.respond({ input: [{ role: 'user', content: 'hello' }] });
  assert.equal(result.provider, 'ollama');
  assert.equal(result.output[0].content[0].text, 'local response');
  assert.equal(seen[0].url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(seen[0].init.headers.authorization, undefined);
  const health = await manager.healthCheck('ollama');
  assert.equal(health.status, 'healthy');
  assert.equal(seen[1].url, 'http://127.0.0.1:11434/api/tags');
  assert.throws(() => model({
    providers: { ollama: { baseUrl: 'http://192.0.2.10:11434/v1' } }
  }), /loopback/);
});

test('model metadata gates tools, vision and context-window use before network requests', async () => {
  let calls = 0;
  const manager = model({
    defaultModel: 'openai/text-only',
    env: { OPENAI_API_KEY: 'test-key' },
    providers: {
      openai: { models: [{
        id: 'text-only', contextWindow: 1024,
        capabilities: { tools: false, vision: false, streaming: false }
      }] }
    },
    fetchImpl: async () => { calls++; return json({ choices: [{ message: { content: 'unused' } }] }); }
  });
  await assert.rejects(() => manager.respond({ tools: [TOOL] }), /not declared tool-capable/);
  await assert.rejects(() => manager.respond({
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] }]
  }), /not declared vision-capable/);
  await assert.rejects(() => manager.respond({
    input: [{ role: 'user', content: 'x'.repeat(10000) }]
  }), /context budget/);
  assert.equal(calls, 0);
  assert.throws(() => manager.resolveModel('openai/not-configured'), /explicit capability metadata/);
});

test('usage callback receives per-agent provider metadata and estimated cost', async () => {
  const usages = [];
  const manager = model({
    env: { OPENAI_API_KEY: 'usage-test-key' },
    defaultModel: 'openai/priced',
    providers: {
      openai: { models: [{
        id: 'priced', contextWindow: 8192,
        pricing: { inputPerMillionUSD: 1, outputPerMillionUSD: 2 }
      }] }
    },
    onUsage: async (value) => usages.push(value),
    fetchImpl: async () => json({
      choices: [{ message: { content: 'done' } }],
      usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 }
    })
  });
  await manager.respond({ agentId: 'agent-a', taskId: 'task-a' });
  assert.equal(usages[0].agentId, 'agent-a');
  assert.equal(usages[0].provider, 'openai');
  assert.equal(usages[0].usage.estimatedCostUSD, 0.00015);
});

test('OpenAI-compatible streaming assembles text deltas and reports incremental chunks', async () => {
  const stream = [
    'data: {"choices":[{"delta":{"content":"hello "}}]}',
    '',
    'data: {"choices":[{"delta":{"content":"world"}}]}',
    '',
    'data: [DONE]',
    ''
  ].join('\n');
  const deltas = [];
  const manager = model({
    env: { GROQ_API_KEY: 'groq-stream-key' },
    defaultModel: 'groq/stream-test',
    providers: { groq: { models: [{
      id: 'stream-test', contextWindow: 8192, capabilities: { streaming: true }
    }] } },
    fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  });
  const result = await manager.respond({ onDelta: (event) => deltas.push(event.text) });
  assert.equal(result.output[0].content[0].text, 'hello world');
  assert.deepEqual(deltas, ['hello ', 'world']);
});

test('Anthropic streaming assembles tool input and incremental text', async () => {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 8 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'checking' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'stream-tool-1', name: TOOL.name, input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"src/index.mjs"}' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } }
  ];
  const stream = events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  const deltas = [];
  const manager = model({
    env: { ANTHROPIC_API_KEY: 'anthropic-stream-key' },
    defaultModel: 'anthropic/claude-stream',
    providers: { anthropic: { models: [{
      id: 'claude-stream', contextWindow: 100000, capabilities: { tools: true, streaming: true }
    }] } },
    fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  });
  const result = await manager.respond({ tools: [TOOL], onDelta: (event) => deltas.push(event.text) });
  assert.equal(result.output[0].content[0].text, 'checking');
  assert.deepEqual(JSON.parse(result.output[1].arguments), { path: 'src/index.mjs' });
  assert.equal(result.usage.totalTokens, 12);
  assert.deepEqual(deltas, ['checking']);
});

test('preserves screenshot image blocks from tool outputs for vision-capable providers', async () => {
  for (const [providerId, envKey, anthropic] of [
    ['openai', 'OPENAI_API_KEY', false],
    ['anthropic', 'ANTHROPIC_API_KEY', true]
  ]) {
    let sent;
    const response = anthropic
      ? { content: [{ type: 'text', text: 'I can see the screenshot.' }], usage: { input_tokens: 10, output_tokens: 5 } }
      : { choices: [{ message: { content: 'I can see the screenshot.' } }] };
    const manager = model({
      env: { [envKey]: 'vision-test-secret' },
      defaultModel: providerId + '/vision-model',
      providers: {
        [providerId]: { models: [{
          id: 'vision-model', contextWindow: 100000,
          capabilities: { vision: true, tools: true }
        }] }
      },
      fetchImpl: async (url, init) => {
        sent = JSON.parse(init.body);
        return json(response);
      }
    });
    await manager.respond({
      tools: [TOOL],
      input: [{
        type: 'function_call_output',
        call_id: 'screenshot-call',
        output: [
          { type: 'input_text', text: 'Fresh desktop screenshot.' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }
        ]
      }]
    });
    if (anthropic) {
      const toolResult = sent.messages[0].content.find((part) => part.type === 'tool_result');
      assert.ok(Array.isArray(toolResult?.content), providerId);
      assert.ok(toolResult.content.some((part) => part.type === 'image'), providerId);
    } else {
      const content = sent.messages[1].content;
      assert.ok(Array.isArray(content), providerId);
      assert.ok(content.some((part) => part.type === 'image_url'), providerId);
    }
  }
});

test('only transient failures trigger compatible fallbacks', async () => {
  const requests = [];
  const manager = model({
    env: { OPENAI_API_KEY: 'primary-key' },
    defaultModel: 'openai/primary',
    fallbackModels: ['ollama/local'],
    providers: {
      openai: { models: [{ id: 'primary', contextWindow: 8192, capabilities: { tools: true } }] },
      ollama: { models: [{ id: 'local', contextWindow: 8192, capabilities: { tools: false } }] }
    },
    fetchImpl: async (url) => {
      requests.push(String(url));
      if (String(url).includes('api.openai.com')) return json({ error: { message: 'temporarily overloaded' } }, 503);
      return json({ choices: [{ message: { content: 'fallback response' } }] });
    }
  });
  await assert.rejects(() => manager.respond({ tools: [TOOL] }), /HTTP 503/);
  assert.equal(requests.length, 1, 'tool requirement must exclude text-only fallback');
  const response = await manager.respond({ tools: [] });
  assert.equal(response.provider, 'ollama');
  assert.equal(requests.length, 3);
});

test('retries a single HTTP 429 response and does not retry permanent 4xx errors', async () => {
  let calls = 0;
  const manager = model({
    env: { OPENAI_API_KEY: 'retry-test-key' },
    defaultModel: 'openai/retry-model',
    providers: { openai: { models: [{ id: 'retry-model', contextWindow: 8192 }] } },
    fetchImpl: async () => {
      calls++;
      return calls === 1
        ? json({ error: { message: 'busy' } }, 429, { 'retry-after': '0' })
        : json({ choices: [{ message: { content: 'recovered' } }] });
    }
  });
  const response = await manager.respond({});
  assert.equal(response.output[0].content[0].text, 'recovered');
  assert.equal(calls, 2);
});

test('does not retry invalid requests or leak provider API keys in errors', async () => {
  let calls = 0;
  const secret = 'do-not-disclose-provider-secret';
  const manager = model({
    env: { OPENAI_API_KEY: secret },
    defaultModel: 'openai/primary',
    providers: { openai: { models: [{ id: 'primary', contextWindow: 8192 }] } },
    fetchImpl: async () => { calls++; return json({ error: { message: secret + ' failed validation' } }, 400); }
  });
  await assert.rejects(() => manager.respond({}), (error) => {
    assert.ok(error.message.includes('[redacted]'));
    assert.ok(!error.message.includes(secret));
    assert.equal(error.status, 400);
    return true;
  });
  assert.equal(calls, 1);
});

test('rejects insecure remote HTTP, embedded credentials and API keys in configuration JSON', () => {
  assert.throws(() => model({ providers: { openai: { baseUrl: 'http://api.example.invalid/v1' } } }), /HTTPS/);
  assert.throws(() => model({ providers: { openai: { baseUrl: 'https://user:password@api.example.invalid/v1' } } }), /credentials/);
  assert.throws(() => model({ providers: { openai: { apiKey: 'must-not-be-persisted' } } }), /environment variables/);
});
