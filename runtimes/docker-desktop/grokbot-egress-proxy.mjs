import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import { domainToASCII } from 'node:url';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export const PROXY_PORT = 3128;
const MAX_RULES = 128;
const MAX_CONNECTIONS = 256;

function normalizeHost(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 253 ||
      value !== value.trim() || /[\s/:@?#\\]/.test(value)) {
    throw new TypeError('Invalid egress hostname');
  }
  const wildcard = value.startsWith('*.');
  const raw = wildcard ? value.slice(2) : value;
  if (!raw || raw.includes('*')) throw new TypeError('Invalid egress wildcard');
  const ascii = domainToASCII(raw.replace(/\.$/, '').toLowerCase());
  if (!ascii || ascii.length > 253 || (wildcard && ascii.split('.').length < 2) || net.isIP(ascii) ||
      ascii.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new TypeError('Egress rules must contain DNS hostnames, not IP addresses');
  }
  return wildcard ? '*.' + ascii : ascii;
}

export function normalizeEgressPolicy(value) {
  if (!Array.isArray(value) || value.length > MAX_RULES) {
    throw new TypeError('Egress allowlist must be an array of at most 128 rules');
  }
  const seen = new Set();
  const rules = value.map((rule) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule) ||
        Object.keys(rule).some((key) => !['host', 'ports'].includes(key)) ||
        typeof rule.host !== 'string' || !Array.isArray(rule.ports) ||
        rule.ports.length < 1 || rule.ports.length > 2 ||
        rule.ports.some((port) => !Number.isInteger(port) || ![80, 443].includes(port))) {
      throw new TypeError('Each egress rule requires a DNS host and ports containing only 80 and/or 443');
    }
    const host = normalizeHost(rule.host);
    const ports = [...new Set(rule.ports)].sort((a, b) => a - b);
    const key = host + ':' + ports.join(',');
    if (seen.has(key)) throw new TypeError('Duplicate egress allowlist rule');
    seen.add(key);
    return { host, ports };
  });
  return rules.sort((a, b) => a.host.localeCompare(b.host));
}

export function hostnameAllowed(host, rules) {
  let normalized;
  try { normalized = normalizeHost(host); }
  catch { return false; }
  return rules.some((rule) => {
    if (rule.host.startsWith('*.')) {
      const suffix = rule.host.slice(1);
      return normalized.endsWith(suffix) && normalized.length > suffix.length;
    }
    return normalized === rule.host;
  });
}

function ipv4Number(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part))) return null;
  const bytes = parts.map(Number);
  if (bytes.some((byte) => byte > 255)) return null;
  return (((bytes[0] * 256 + bytes[1]) * 256 + bytes[2]) * 256 + bytes[3]) >>> 0;
}

function inV4(ip, base, prefix) {
  const address = ipv4Number(ip);
  const network = ipv4Number(base);
  if (address === null || network === null) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (address & mask) === (network & mask);
}

function ipv6Bytes(value) {
  if (typeof value !== 'string' || value.includes('%')) return null;
  let source = value.toLowerCase();
  if (source.includes('.')) {
    const lastColon = source.lastIndexOf(':');
    const ipv4 = source.slice(lastColon + 1);
    const n = ipv4Number(ipv4);
    if (n === null) return null;
    source = source.slice(0, lastColon + 1) +
      ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const halves = source.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const words = [...left, ...Array(missing).fill('0'), ...right];
  if (words.length !== 8 || words.some((part) => !/^[a-f0-9]{1,4}$/.test(part))) return null;
  const bytes = [];
  for (const word of words) {
    const number = Number.parseInt(word, 16);
    bytes.push(number >>> 8, number & 0xff);
  }
  return bytes;
}

export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const blocked = [
      ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
      ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
      ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
      ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
      ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
    ];
    return !blocked.some(([base, prefix]) => inV4(address, base, prefix));
  }
  if (family === 6) {
    const bytes = ipv6Bytes(address);
    if (!bytes || (bytes[0] & 0xe0) !== 0x20) return false; // only 2000::/3 global unicast
    if (bytes[0] === 0x20 && bytes[1] === 0x01 &&
        (bytes[2] === 0x00 || bytes[2] === 0x01) && bytes[3] <= 0xff) return false; // special protocol block
    if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return false; // documentation
    if (bytes[0] === 0x20 && bytes[1] === 0x02) return false; // 6to4 embeds IPv4
    if (bytes[0] === 0x3f && bytes[1] === 0xff) return false; // documentation prefix
    return true;
  }
  return false;
}

export async function authorizeDestination(host, port, rules, lookup = dns.lookup, lookupTimeoutMs = 3000) {
  if (!Number.isInteger(port) || ![80, 443].includes(port) ||
      !hostnameAllowed(host, rules) ||
      !rules.some((rule) => hostnameAllowed(host, [rule]) && rule.ports.includes(port))) {
    const error = new Error('Destination is not in the administrator allowlist');
    error.code = 'EGRESS_DENIED';
    throw error;
  }
  let answers;
  let timeout;
  try {
    if (!Number.isInteger(lookupTimeoutMs) || lookupTimeoutMs < 1 || lookupTimeoutMs > 30_000) {
      throw new TypeError('Invalid DNS lookup timeout');
    }
    answers = await Promise.race([
      Promise.resolve().then(() => lookup(host, { all: true, verbatim: true })),
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          const error = new Error('Destination DNS lookup timed out');
          error.code = 'EGRESS_DNS_FAILED';
          reject(error);
        }, lookupTimeoutMs);
        timeout.unref?.();
      })
    ]);
  } catch {
    const error = new Error('Destination DNS lookup failed or timed out');
    error.code = 'EGRESS_DNS_FAILED';
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  if (!Array.isArray(answers) || answers.length === 0) {
    const error = new Error('Destination DNS lookup returned no addresses');
    error.code = 'EGRESS_DNS_FAILED';
    throw error;
  }
  if (answers.some((entry) => !entry || typeof entry !== 'object' ||
      !['4', '6'].includes(String(entry.family)) ||
      net.isIP(entry.address) !== Number(entry.family) ||
      !isPublicAddress(entry.address))) {
    const error = new Error('Destination resolved to a malformed, prohibited or non-public address');
    error.code = 'EGRESS_ADDRESS_DENIED';
    throw error;
  }
  const selected = answers.find((entry) => entry.family === 4) ?? answers[0];
  return { host, port, address: selected.address, family: selected.family };
}

function response(socket, status, message) {
  if (socket.destroyed) return;
  socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ' +
    Buffer.byteLength(message) + '\r\n\r\n' + message);
}

function cleanHeaders(headers, host) {
  const copy = { ...headers };
  for (const name of Object.keys(copy)) {
    if (['proxy-authorization', 'proxy-connection', 'connection', 'keep-alive', 'transfer-encoding'].includes(name.toLowerCase())) {
      delete copy[name];
    }
  }
  copy.host = host;
  copy.connection = 'close';
  return copy;
}

function connectTunnel(client, target, policy, lookup) {
  const match = /^(\[[0-9a-f:]+\]|[^:]+):(\d{1,5})$/i.exec(target);
  if (!match) return response(client, '400 Bad Request', 'Invalid CONNECT authority');
  const host = match[1].startsWith('[') ? match[1].slice(1, -1) : match[1];
  const port = Number(match[2]);
  void authorizeDestination(host, port, policy, lookup).then((destination) => {
    if (client.destroyed) return;
    const upstream = net.connect({ host: destination.address, family: destination.family, port: destination.port });
    upstream.setTimeout(60_000, () => upstream.destroy());
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: GrokBot-Egress\r\n\r\n');
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.once('error', () => response(client, '502 Bad Gateway', 'Egress connection failed'));
    client.once('error', () => upstream.destroy());
    client.once('close', () => upstream.destroy());
  }).catch((error) => {
    response(client, error?.code === 'EGRESS_DENIED' || error?.code === 'EGRESS_ADDRESS_DENIED'
      ? '403 Forbidden' : '502 Bad Gateway', 'Egress request denied');
  });
}

function httpError(response, statusCode, message) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(statusCode, {
    'content-type': 'text/plain',
    'content-length': Buffer.byteLength(message),
    'connection': 'close',
    'cache-control': 'no-store'
  });
  response.end(message);
}

export function createEgressProxyServer({ policy, lookup = dns.lookup, requestImpl = http.request } = {}) {
  const rules = normalizeEgressPolicy(policy ?? []);
  const server = http.createServer((request, client) => {
    if (request.method === 'GET' && request.url === '/health') {
      const body = JSON.stringify({ ok: true, service: 'grokbot-egress-proxy' });
      return httpError(client, 200, body);
    }
    let target;
    try {
      target = new URL(request.url);
    } catch {
      return httpError(client, 400, 'Absolute HTTP proxy URL required');
    }
    if (target.protocol !== 'http:' || target.username || target.password || target.hash ||
        target.hostname !== target.hostname.toLowerCase() || net.isIP(target.hostname)) {
      return httpError(client, 403, 'Destination denied');
    }
    const host = target.hostname;
    const port = Number(target.port || 80);
    const hostHeader = target.host;
    void authorizeDestination(host, port, rules, lookup).then((destination) => {
      if (client.destroyed) return;
      const upstream = requestImpl({
        hostname: destination.address,
        family: destination.family,
        port: destination.port,
        method: request.method,
        path: target.pathname + target.search,
        headers: cleanHeaders(request.headers, hostHeader),
        setHost: false,
        agent: false
      }, (upstreamResponse) => {
        client.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(client);
      });
      upstream.setTimeout(60_000, () => upstream.destroy());
      upstream.once('error', () => httpError(client, 502, 'Egress connection failed'));
      client.once('error', () => upstream.destroy());
      request.pipe(upstream);
    }).catch((error) => {
      httpError(client, error?.code === 'EGRESS_DENIED' || error?.code === 'EGRESS_ADDRESS_DENIED'
        ? 403 : 502, 'Egress request denied');
    });
  });
  server.on('connect', (request, client) => connectTunnel(client, request.url, rules, lookup));
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}

export function startEgressProxy({ policy, port = PROXY_PORT, host = '0.0.0.0' } = {}) {
  const server = createEgressProxyServer({ policy });
  server.listen(port, host);
  return server;
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (scriptPath === import.meta.url) {
  let policy;
  try { policy = JSON.parse(process.env.GROKBOT_EGRESS_POLICY ?? '[]'); }
  catch {
    console.error('[grokbot-egress] invalid policy configuration');
    process.exit(1);
  }
  const server = startEgressProxy({ policy });
  server.on('error', () => {
    console.error('[grokbot-egress] listener failed closed');
    process.exit(1);
  });
}
