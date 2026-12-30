import { isIP } from 'node:net';

function endpointFor(baseUrl) {
  let url;
  try { url = new URL(baseUrl); } catch { throw new TypeError('Model base URL must be valid'); }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const local = ['127.0.0.1', '::1', 'localhost'].includes(host) || isIP(host) !== 0;
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new TypeError('Model provider must use HTTPS, except for explicit local inference endpoints');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TypeError('Model base URL must not contain credentials, query strings or fragments');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/';
  return new URL('responses', url);
}

function safeMessage(text) {
  return String(text ?? 'Model request failed')
    .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .slice(0, 1000);
}

export function createResponsesApiModel(options = {}) {
  if (typeof options.apiKey !== 'string' || options.apiKey.length < 1) throw new TypeError('Model API key is required');
  if (typeof options.model !== 'string' || !options.model.trim()) throw new TypeError('Model name is required');
  const endpoint = endpointFor(options.baseUrl ?? 'https://api.x.ai/v1');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required');
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 360_000) throw new TypeError('timeoutMs must be between 1000 and 360000');

  return {
    async respond(request) {
      const controller = new AbortController();
      const onAbort = () => controller.abort(request.signal?.reason);
      if (request.signal?.aborted) onAbort();
      else request.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(new Error('Model request timed out')), timeoutMs);
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + options.apiKey,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            model: request.model ?? options.model,
            instructions: request.instructions,
            input: request.input,
            tools: request.tools,
            store: false,
            stream: false
          }),
          signal: controller.signal
        });
        if (!response.ok) {
          let message = 'Model provider returned HTTP ' + response.status;
          try {
            const body = await response.json();
            message += ': ' + safeMessage(body?.error?.message ?? body?.message);
          } catch {}
          const error = new Error(message);
          error.status = response.status;
          throw error;
        }
        const result = await response.json();
        if (!Array.isArray(result.output)) throw new Error('Model provider returned no Responses API output array');
        return result;
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener('abort', onAbort);
      }
    }
  };
}
