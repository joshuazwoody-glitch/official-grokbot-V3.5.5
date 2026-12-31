const PROVIDERS = Object.freeze({
  openai: { protocol: 'openai-chat', baseUrl: 'https://api.openai.com/v1', keyEnv: ['OPENAI_API_KEY'], healthPath: 'models' },
  anthropic: { protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', keyEnv: ['ANTHROPIC_API_KEY'], healthPath: 'v1/models' },
  google: { protocol: 'openai-chat', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', keyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], healthPath: 'models' },
  xai: { protocol: 'openai-chat', baseUrl: 'https://api.x.ai/v1', keyEnv: ['XAI_API_KEY'], healthPath: 'models' },
  openrouter: { protocol: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: ['OPENROUTER_API_KEY'], healthPath: 'models' },
  groq: { protocol: 'openai-chat', baseUrl: 'https://api.groq.com/openai/v1', keyEnv: ['GROQ_API_KEY'], healthPath: 'models' },
  cerebras: { protocol: 'openai-chat', baseUrl: 'https://api.cerebras.ai/v1', keyEnv: ['CEREBRAS_API_KEY'], healthPath: 'models' },
  nvidia: { protocol: 'openai-chat', baseUrl: 'https://integrate.api.nvidia.com/v1', keyEnv: ['NVIDIA_API_KEY', 'NVIDIA_NIM_API_KEY'], healthPath: 'models' },
  mistral: { protocol: 'openai-chat', baseUrl: 'https://api.mistral.ai/v1', keyEnv: ['MISTRAL_API_KEY'], healthPath: 'models' },
  ollama: { protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', keyEnv: [], healthPath: 'api/tags', local: true }
});
const MAX_TIMEOUT_MS = 120000;
const MAX_RETRY_WAIT_MS = 2000;
const MAX_ERROR_LENGTH = 800;

function isLoopback(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function normalizeBaseUrl(value, providerId) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid base URL for provider ' + providerId); }
  if (url.username || url.password || url.search || url.hash) {
    throw new TypeError('Provider base URLs cannot contain credentials, query strings or fragments');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new TypeError('Provider base URLs must use HTTPS; HTTP is allowed only for loopback services such as Ollama');
  }
  return url.toString().replace(/\/+$/, '');
}

function parseModels(value) {
  const entries = Array.isArray(value)
    ? value
    : value && typeof value === 'object'
      ? Object.entries(value).map(([id, metadata]) => ({ id, ...(metadata ?? {}) }))
      : [];
  return entries.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        typeof entry.id !== 'string' || !entry.id.trim() || entry.id.length > 256) {
      throw new TypeError('Each configured model requires a non-empty id');
    }
    const capabilities = entry.capabilities ?? {};
    if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
      throw new TypeError('Model capabilities must be an object');
    }
    for (const key of ['tools', 'vision', 'streaming']) {
      if (capabilities[key] !== undefined && typeof capabilities[key] !== 'boolean') {
        throw new TypeError('Model capability ' + key + ' must be boolean');
      }
    }
    const contextWindow = entry.contextWindow ?? null;
    if (contextWindow !== null && (!Number.isInteger(contextWindow) || contextWindow < 1024 || contextWindow > 10000000)) {
      throw new TypeError('Model contextWindow must be between 1024 and 10000000');
    }
    const pricing = entry.pricing ?? {};
    if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) {
      throw new TypeError('Model pricing must be an object');
    }
    for (const key of ['inputPerMillionUSD', 'outputPerMillionUSD']) {
      if (pricing[key] !== undefined &&
          (typeof pricing[key] !== 'number' || !Number.isFinite(pricing[key]) || pricing[key] < 0 || pricing[key] > 100000)) {
        throw new TypeError('Model pricing ' + key + ' must be a non-negative number');
      }
    }
    const maxOutputTokens = entry.maxOutputTokens ?? 4096;
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 1000000) {
      throw new TypeError('Model maxOutputTokens must be between 1 and 1000000');
    }
    return Object.freeze({
      id: entry.id,
      displayName: typeof entry.displayName === 'string' ? entry.displayName.slice(0, 120) : entry.id,
      contextWindow,
      maxOutputTokens,
      capabilities: Object.freeze({
        tools: capabilities.tools === true,
        vision: capabilities.vision === true,
        streaming: capabilities.streaming === true
      }),
      pricing: Object.freeze({
        inputPerMillionUSD: pricing.inputPerMillionUSD ?? null,
        outputPerMillionUSD: pricing.outputPerMillionUSD ?? null
      })
    });
  });
}

function parseModelRef(value, fallback) {
  const ref = value ?? fallback;
  if (ref && typeof ref === 'object' && !Array.isArray(ref) &&
      typeof ref.provider === 'string' && typeof ref.id === 'string') {
    return { provider: ref.provider.toLowerCase(), id: ref.id };
  }
  if (typeof ref !== 'string' || !ref.trim()) {
    throw new Error('No model selected. Set GROKBOT_DEFAULT_MODEL or choose a model for this agent.');
  }
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash === ref.length - 1) {
    throw new Error('Model must use provider/model-id notation, for example ollama/qwen3:8b');
  }
  let provider = ref.slice(0, slash).toLowerCase();
  if (provider === 'gemini') provider = 'google';
  return { provider, id: ref.slice(slash + 1) };
}

function redact(value, secrets = []) {
  let message = String(value ?? 'Provider request failed');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) message = message.split(secret).join('[redacted]');
  }
  return message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/x-api-key\s*[:=]\s*\S+/gi, 'x-api-key: [redacted]')
    .slice(0, MAX_ERROR_LENGTH);
}

function jsonContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => ['input_text', 'output_text', 'text'].includes(part?.type))
    .map((part) => String(part.text ?? '')).join('');
}

function hasImages(history) {
  return (history ?? []).some((item) =>
    item?.type === 'input_image' ||
    [item?.content, item?.output].some((value) =>
      Array.isArray(value) && value.some((part) => part?.type === 'input_image' || part?.type === 'image_url')
    )
  );
}

function chatToolOutput(value, supportsVision) {
  if (!Array.isArray(value)) return String(value ?? '');
  const parts = [];
  for (const part of value) {
    if (part?.type === 'input_text' || part?.type === 'text') {
      parts.push({ type: 'text', text: String(part.text ?? '') });
    } else if (part?.type === 'input_image' || part?.type === 'image_url') {
      parts.push(...convertImages([part], supportsVision));
    }
  }
  return parts.length ? parts : JSON.stringify(value);
}

function anthropicToolOutput(value, supportsVision) {
  if (!Array.isArray(value)) return String(value ?? '');
  const blocks = [];
  for (const part of value) {
    if (part?.type === 'input_text' || part?.type === 'text') {
      blocks.push({ type: 'text', text: String(part.text ?? '') });
    } else if (supportsVision && (part?.type === 'input_image' || part?.type === 'image_url')) {
      const imageUrl = part.image_url?.url ?? part.image_url ?? part.url ?? '';
      const match = /^data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(imageUrl);
      if (match) blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: match[1], data: match[2] }
      });
    }
  }
  return blocks.length ? blocks : JSON.stringify(value);
}

function convertImages(content, enabled) {
  if (!enabled || !Array.isArray(content)) return [];
  return content.filter((part) => part?.type === 'input_image' || part?.type === 'image_url')
    .map((part) => {
      const url = part.image_url?.url ?? part.image_url ?? part.url ?? null;
      return typeof url === 'string' && url ? { type: 'image_url', image_url: { url } } : null;
    }).filter(Boolean);
}

function toChatMessages(instructions, history, supportsVision) {
  const messages = [{ role: 'system', content: String(instructions ?? '') }];
  for (const item of history ?? []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'function_call') {
      let previous = messages.at(-1);
      if (!previous || previous.role !== 'assistant' || !Array.isArray(previous.tool_calls)) {
        previous = { role: 'assistant', content: null, tool_calls: [] };
        messages.push(previous);
      }
      previous.tool_calls.push({
        id: String(item.call_id ?? ''),
        type: 'function',
        function: { name: String(item.name ?? ''), arguments: String(item.arguments ?? '{}') }
      });
    } else if (item.type === 'function_call_output') {
      messages.push({ role: 'tool', tool_call_id: String(item.call_id ?? ''), content: chatToolOutput(item.output, supportsVision) });
    } else if (item.type === 'message' || ['user', 'assistant'].includes(item.role)) {
      const role = item.role === 'assistant' ? 'assistant' : 'user';
      const text = jsonContent(item.content);
      const images = convertImages(item.content, supportsVision);
      messages.push({ role, content: images.length ? [{ type: 'text', text }, ...images] : text });
    }
  }
  return messages;
}

function toAnthropicMessages(history, supportsVision) {
  const messages = [];
  const append = (role, blocks) => {
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };
  for (const item of history ?? []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'function_call') {
      let input = {};
      try { input = JSON.parse(item.arguments ?? '{}'); } catch {}
      append('assistant', [{
        type: 'tool_use', id: String(item.call_id ?? ''), name: String(item.name ?? ''), input
      }]);
    } else if (item.type === 'function_call_output') {
      append('user', [{
        type: 'tool_result', tool_use_id: String(item.call_id ?? ''), content: anthropicToolOutput(item.output, supportsVision)
      }]);
    } else if (item.type === 'message' || ['user', 'assistant'].includes(item.role)) {
      const text = jsonContent(item.content);
      const blocks = text ? [{ type: 'text', text }] : [];
      if (supportsVision && Array.isArray(item.content)) {
        for (const part of item.content.filter((candidate) => candidate?.type === 'input_image')) {
          const url = part.image_url?.url ?? part.image_url ?? part.url ?? '';
          const match = /^data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(url);
          if (match) blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: match[1], data: match[2] }
          });
        }
      }
      append(item.role === 'assistant' ? 'assistant' : 'user', blocks.length ? blocks : [{ type: 'text', text: '' }]);
    }
  }
  return messages;
}

function normalizeUsage(raw = {}, model) {
  const input = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0);
  const output = Number(raw.completion_tokens ?? raw.output_tokens ?? 0);
  const total = Number(raw.total_tokens ?? input + output);
  const usage = {
    inputTokens: Number.isFinite(input) && input >= 0 ? input : 0,
    outputTokens: Number.isFinite(output) && output >= 0 ? output : 0,
    totalTokens: Number.isFinite(total) && total >= 0 ? total : 0
  };
  if (model.pricing.inputPerMillionUSD !== null && model.pricing.outputPerMillionUSD !== null) {
    usage.estimatedCostUSD =
      (usage.inputTokens * model.pricing.inputPerMillionUSD +
       usage.outputTokens * model.pricing.outputPerMillionUSD) / 1000000;
  }
  return usage;
}

function chatResult(data, model, providerId) {
  const choice = data?.choices?.[0];
  const message = choice?.message ?? {};
  const output = [];
  if (typeof message.content === 'string' && message.content.length) {
    output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: message.content }] });
  }
  for (const call of message.tool_calls ?? []) {
    output.push({
      type: 'function_call',
      call_id: String(call.id ?? ''),
      name: String(call.function?.name ?? ''),
      arguments: String(call.function?.arguments ?? '{}')
    });
  }
  return {
    output, usage: normalizeUsage(data?.usage, model),
    provider: providerId, model: model.id, finishReason: choice?.finish_reason ?? null
  };
}

function anthropicResult(data, model, providerId) {
  const output = [];
  const text = [];
  for (const block of data?.content ?? []) {
    if (block?.type === 'text' && block.text) text.push(block.text);
    if (block?.type === 'tool_use') {
      output.push({
        type: 'function_call', call_id: String(block.id ?? ''), name: String(block.name ?? ''),
        arguments: JSON.stringify(block.input ?? {})
      });
    }
  }
  if (text.length) output.unshift({
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text: text.join('') }]
  });
  return {
    output,
    usage: normalizeUsage({
      input_tokens: data?.usage?.input_tokens, output_tokens: data?.usage?.output_tokens
    }, model),
    provider: providerId, model: model.id, finishReason: data?.stop_reason ?? null
  };
}

async function readEventStream(response, signal, onEvent) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    throw new Error('Provider stream response has no readable body');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const consume = async (block) => {
    const data = block.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');
    if (!data || data === '[DONE]') return;
    try { await onEvent(JSON.parse(data)); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  };
  try {
    while (true) {
      if (signal?.aborted) throw new Error('Provider stream cancelled');
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        await consume(block);
      }
    }
    buffer += decoder.decode().replace(/\r\n/g, '\n');
    if (buffer.trim()) await consume(buffer);
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

async function chatStreamResult(response, model, providerId, onDelta, signal) {
  let text = '';
  let usageRaw = {};
  const toolCalls = new Map();
  await readEventStream(response, signal, async (event) => {
    if (event.usage) usageRaw = event.usage;
    const delta = event.choices?.[0]?.delta;
    if (typeof delta?.content === 'string' && delta.content) {
      text += delta.content;
      if (typeof onDelta === 'function') {
        await onDelta({ type: 'text', text: delta.content, provider: providerId, model: model.id });
      }
    }
    for (const call of delta?.tool_calls ?? []) {
      const index = Number.isInteger(call.index) ? call.index : toolCalls.size;
      const current = toolCalls.get(index) ?? { index, id: '', name: '', arguments: '' };
      if (call.id) current.id += call.id;
      if (call.function?.name) current.name += call.function.name;
      if (call.function?.arguments) current.arguments += call.function.arguments;
      toolCalls.set(index, current);
    }
  });
  const output = [];
  if (text) output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  for (const call of [...toolCalls.values()].sort((a, b) => a.index - b.index)) {
    output.push({
      type: 'function_call', call_id: call.id, name: call.name,
      arguments: call.arguments || '{}'
    });
  }
  return { output, usage: normalizeUsage(usageRaw, model), provider: providerId, model: model.id };
}

async function anthropicStreamResult(response, model, providerId, onDelta, signal) {
  const blocks = new Map();
  let usage = {};
  let stopReason = null;
  await readEventStream(response, signal, async (event) => {
    if (event.type === 'message_start') usage = event.message?.usage ?? {};
    if (event.type === 'content_block_start') {
      const block = event.content_block ?? {};
      blocks.set(event.index, block.type === 'tool_use'
        ? { type: 'tool_use', id: block.id ?? '', name: block.name ?? '', json: '' }
        : { type: 'text', text: block.text ?? '' });
    }
    if (event.type === 'content_block_delta') {
      const entry = blocks.get(event.index);
      const delta = event.delta ?? {};
      if (entry?.type === 'text' && delta.type === 'text_delta') {
        entry.text += delta.text ?? '';
        if (delta.text && typeof onDelta === 'function') {
          await onDelta({ type: 'text', text: delta.text, provider: providerId, model: model.id });
        }
      }
      if (entry?.type === 'tool_use' && delta.type === 'input_json_delta') {
        entry.json += delta.partial_json ?? '';
      }
    }
    if (event.type === 'message_delta') {
      stopReason = event.delta?.stop_reason ?? stopReason;
      usage.output_tokens = event.usage?.output_tokens ?? usage.output_tokens;
    }
  });
  const output = [];
  const text = [...blocks.values()].filter((block) => block.type === 'text').map((block) => block.text).join('');
  if (text) output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  for (const block of blocks.values()) {
    if (block.type !== 'tool_use') continue;
    let input = {};
    try { input = JSON.parse(block.json || '{}'); } catch { throw new Error('Provider streamed malformed tool arguments'); }
    output.push({
      type: 'function_call', call_id: String(block.id), name: String(block.name),
      arguments: JSON.stringify(input)
    });
  }
  return {
    output,
    usage: normalizeUsage({
      input_tokens: usage.input_tokens, output_tokens: usage.output_tokens
    }, model),
    provider: providerId, model: model.id, finishReason: stopReason
  };
}

function estimatedTokens(request) {
  return Math.ceil((
    String(request.instructions ?? '').length +
    JSON.stringify(request.input ?? []).length +
    JSON.stringify(request.tools ?? []).length
  ) / 4);
}

function createHttpError(status, detail, secrets) {
  const error = new Error('Provider request failed (HTTP ' + status + '): ' + redact(detail, secrets));
  error.status = status;
  error.retryable = status === 429 || status >= 500;
  return error;
}

export function createProviderManagerModel(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const env = options.env ?? process.env;
  if (typeof fetchImpl !== 'function') throw new TypeError('Provider manager requires fetch');
  const configuration = options.providers ?? {};
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) {
    throw new TypeError('Provider configuration must be an object keyed by provider ID');
  }
  const timeoutMs = options.timeoutMs ?? MAX_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 360000) {
    throw new TypeError('Provider timeout must be between 1000 and 360000 milliseconds');
  }
  const defaultModel = options.defaultModel ?? env.GROKBOT_DEFAULT_MODEL ?? null;
  const fallbackModels = options.fallbackModels ?? String(env.GROKBOT_FALLBACK_MODELS ?? '')
    .split(',').map((item) => item.trim()).filter(Boolean);
  if (!Array.isArray(fallbackModels) || fallbackModels.length > 8) {
    throw new TypeError('At most eight fallback models may be configured');
  }
  const onUsage = options.onUsage;

  for (const id of Object.keys(configuration)) {
    if (!Object.hasOwn(PROVIDERS, id)) throw new TypeError('Unsupported model provider: ' + id);
    if (Object.hasOwn(configuration[id] ?? {}, 'apiKey')) {
      throw new TypeError('API keys must be supplied through provider environment variables, not provider configuration');
    }
  }

  const providers = new Map();
  for (const [id, defaults] of Object.entries(PROVIDERS)) {
    const config = configuration[id] ?? {};
    if (config.enabled === false) continue;
    const key = defaults.keyEnv.map((name) => env[name]).find((value) => typeof value === 'string' && value.length > 0) ?? null;
    providers.set(id, {
      id,
      protocol: defaults.protocol,
      baseUrl: normalizeBaseUrl(config.baseUrl ?? defaults.baseUrl, id),
      apiKey: key,
      configured: defaults.local === true || key !== null,
      local: defaults.local === true,
      healthPath: config.healthPath ?? defaults.healthPath,
      retry429: config.retry429 !== false,
      models: parseModels(config.models)
    });
  }

  function resolveModel(modelRef) {
    const parsed = parseModelRef(modelRef, defaultModel);
    const provider = providers.get(parsed.provider);
    if (!provider) throw new Error('Provider is disabled: ' + parsed.provider);
    if (!provider.configured) {
      throw new Error('Provider ' + provider.id + ' is not configured; set its API-key environment variable. Ollama requires no paid API key.');
    }
    const model = provider.models.find((item) => item.id === parsed.id);
    if (!model) {
      throw new Error('Model ' + provider.id + '/' + parsed.id + ' has no explicit capability metadata. Configure its contextWindow and capabilities first.');
    }
    return { provider, model };
  }

  async function fetchResponse(url, init, provider, signal, consume) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw new Error('Model request cancelled');
      const controller = new AbortController();
      const abort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => controller.abort(new Error('Provider request timed out')), timeoutMs);
      try {
        let response;
        try {
          response = await fetchImpl(url, { ...init, signal: controller.signal, redirect: 'error' });
        } catch (error) {
          if (signal?.aborted) throw new Error('Model request cancelled');
          const network = new Error('Provider network request failed: ' + redact(error?.message, [provider.apiKey]));
          network.retryable = true;
          throw network;
        }
        if (response.status === 429 && provider.retry429 && attempt === 0) {
          const seconds = Number(response.headers.get('retry-after') ?? 0);
          const delay = Math.max(0, Math.min(MAX_RETRY_WAIT_MS, Number.isFinite(seconds) ? seconds * 1000 : 0));
          try { await response.body?.cancel(); } catch {}
          if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        if (!response.ok) {
          let detail = response.statusText;
          try {
            const raw = await response.text();
            try { detail = JSON.parse(raw)?.error?.message ?? JSON.parse(raw)?.message ?? raw; }
            catch { detail = raw || detail; }
          } catch {}
          throw createHttpError(response.status, detail, [provider.apiKey]);
        }
        return await consume(response, controller.signal);
      } catch (error) {
        if (signal?.aborted) throw new Error('Model request cancelled');
        if (controller.signal.aborted && !signal?.aborted) {
          const timeout = new Error('Provider request timed out');
          timeout.retryable = true;
          throw timeout;
        }
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    }
    throw new Error('Provider request exhausted its retry allowance');
  }

  async function perform(modelRef, request) {
    const { provider, model } = resolveModel(modelRef);
    const needsTools = Array.isArray(request.tools) && request.tools.length > 0;
    const needsVision = hasImages(request.input);
    if (needsTools && !model.capabilities.tools) {
      throw new Error('Model ' + provider.id + '/' + model.id + ' is not declared tool-capable; set capabilities.tools=true only when supported.');
    }
    if (needsVision && !model.capabilities.vision) {
      throw new Error('Model ' + provider.id + '/' + model.id + ' is not declared vision-capable; set capabilities.vision=true only when supported.');
    }
    const promptTokens = estimatedTokens(request);
    if (model.contextWindow && promptTokens > Math.floor(model.contextWindow * 0.92)) {
      throw new Error('Estimated prompt exceeds the safe 92% context budget for ' + provider.id + '/' + model.id);
    }
    const stream = model.capabilities.streaming;
    const anthropic = provider.protocol === 'anthropic-messages';
    const url = provider.baseUrl.replace(/\/+$/, '') + (anthropic ? '/v1/messages' : '/chat/completions');
    const body = anthropic
      ? {
          model: model.id,
          max_tokens: model.maxOutputTokens,
          system: String(request.instructions ?? ''),
          messages: toAnthropicMessages(request.input, model.capabilities.vision),
          stream
        }
      : {
          model: model.id,
          max_tokens: model.maxOutputTokens,
          messages: toChatMessages(request.instructions, request.input, model.capabilities.vision),
          stream
        };
    if (needsTools && model.capabilities.tools) {
      body.tools = anthropic
        ? request.tools.map((tool) => ({
            name: tool.name, description: tool.description, input_schema: tool.parameters
          }))
        : request.tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: tool.parameters }
          }));
      if (!anthropic) body.tool_choice = 'auto';
    }
    const headers = { 'content-type': 'application/json' };
    if (provider.apiKey) {
      if (anthropic) {
        headers['x-api-key'] = provider.apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        headers.authorization = 'Bearer ' + provider.apiKey;
      }
    }
    if (provider.id === 'openrouter') {
      headers['HTTP-Referer'] = options.openRouterReferer ?? 'https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5';
      headers['X-Title'] = 'GrokBot';
    }
    return fetchResponse(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    }, provider, request.signal, async (response, signal) => {
      if (!stream) {
        let data;
        try { data = await response.json(); }
        catch { throw new Error('Provider returned invalid JSON'); }
        return anthropic ? anthropicResult(data, model, provider.id) : chatResult(data, model, provider.id);
      }
      return anthropic
        ? anthropicStreamResult(response, model, provider.id, request.onDelta, signal)
        : chatStreamResult(response, model, provider.id, request.onDelta, signal);
    });
  }

  async function respond(request = {}) {
    const selected = request.model ?? defaultModel;
    if (!selected) {
      throw new Error('No model selected. Configure GROKBOT_DEFAULT_MODEL or select a provider/model for the agent.');
    }
    try {
      const result = await perform(selected, request);
      if (typeof onUsage === 'function') {
        const parsed = parseModelRef(selected, defaultModel);
        await onUsage({
          agentId: request.agentId ?? null,
          taskId: request.taskId ?? null,
          provider: parsed.provider,
          model: parsed.id,
          usage: result.usage
        });
      }
      return result;
    } catch (primaryError) {
      const retryable = primaryError?.retryable === true ||
        primaryError?.status === 429 || (primaryError?.status >= 500 && primaryError?.status <= 599);
      if (!retryable || request.signal?.aborted) throw primaryError;
      for (const fallback of fallbackModels) {
        if (fallback === selected) continue;
        try {
          const candidate = resolveModel(fallback);
          if (request.tools?.length && !candidate.model.capabilities.tools) continue;
          if (hasImages(request.input) && !candidate.model.capabilities.vision) continue;
          const result = await perform(fallback, request);
          if (typeof onUsage === 'function') {
            await onUsage({
              agentId: request.agentId ?? null,
              taskId: request.taskId ?? null,
              provider: candidate.provider.id,
              model: candidate.model.id,
              usage: result.usage
            });
          }
          return result;
        } catch (fallbackError) {
          if (request.signal?.aborted) throw primaryError;
        }
      }
      throw primaryError;
    }
  }

  function listProviders() {
    return [...providers.values()].map((provider) => ({
      id: provider.id,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      configured: provider.configured,
      local: provider.local,
      models: provider.models.map((model) => ({
        id: model.id,
        displayName: model.displayName,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        capabilities: { ...model.capabilities },
        pricing: { ...model.pricing }
      }))
    }));
  }

  async function healthCheck(providerId, signal) {
    const provider = providers.get(providerId);
    if (!provider) throw new Error('Unknown provider: ' + providerId);
    if (!provider.configured) return { provider: providerId, ok: false, status: 'not_configured' };
    const base = provider.id === 'ollama' ? provider.baseUrl.replace(/\/v1\/?$/, '') : provider.baseUrl;
    const url = base.replace(/\/+$/, '') + '/' + provider.healthPath.replace(/^\/+/, '');
    const headers = {};
    if (provider.apiKey) {
      if (provider.protocol === 'anthropic-messages') {
        headers['x-api-key'] = provider.apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else headers.authorization = 'Bearer ' + provider.apiKey;
    }
    try {
      const result = await fetchResponse(url, { method: 'GET', headers }, provider, signal, async (response) => ({
        httpStatus: response.status
      }));
      return { provider: providerId, ok: true, status: 'healthy', httpStatus: result.httpStatus };
    } catch (error) {
      return {
        provider: providerId, ok: false,
        status: error.status ? 'unhealthy' : 'unreachable',
        ...(error.status ? { httpStatus: error.status } : {}),
        error: redact(error.message, [provider.apiKey])
      };
    }
  }

  return { respond, listProviders, healthCheck, resolveModel(modelRef) {
    const { provider, model } = resolveModel(modelRef);
    return {
      provider: provider.id,
      id: model.id,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      capabilities: { ...model.capabilities },
      pricing: { ...model.pricing }
    };
  } };
}
