import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import {
  authorizeDestination, createEgressProxyServer, hostnameAllowed, isPublicAddress, normalizeEgressPolicy
} from './grokbot-egress-proxy.mjs';

test('administrator allowlist accepts exact hosts and explicit subdomain wildcards only', () => {
  const rules = normalizeEgressPolicy([
    { host: 'example.com', ports: [443] },
    { host: '*.trusted.example', ports: [80, 443] }
  ]);
  assert.equal(hostnameAllowed('example.com', rules), true);
  assert.equal(hostnameAllowed('api.trusted.example', rules), true);
  assert.equal(hostnameAllowed('trusted.example', rules), false);
  assert.equal(hostnameAllowed('notexample.com', rules), false);
  assert.equal(hostnameAllowed('evil.example', rules), false);
  assert.throws(() => normalizeEgressPolicy([{ host: '127.0.0.1', ports: [443] }]));
  assert.throws(() => normalizeEgressPolicy([{ host: 'example.com', ports: [22] }]));
  assert.throws(() => normalizeEgressPolicy([{ host: '*.com', ports: [443] }]));
});

test('IPv4 and IPv6 public-address filter rejects private, loopback, link-local, metadata and special ranges', () => {
  for (const address of [
    '0.0.0.0', '10.0.0.2', '100.64.0.1', '127.0.0.1',
    '169.254.169.254', '172.16.0.1', '192.168.1.1',
    '192.0.2.1', '198.18.0.1', '203.0.113.1', '224.0.0.1',
    '::', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1',
    'ff02::1', '2001:db8::1', '2001:0:1::1', '2002:0808:0808::1',
    '3fff::1'
  ]) assert.equal(isPublicAddress(address), false, address);

  for (const address of ['1.1.1.1', '8.8.8.8', '93.184.216.34',
    '2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test('DNS authorization pins a public address and rejects mixed public/private A or AAAA answers', async () => {
  const rules = normalizeEgressPolicy([{ host: 'example.com', ports: [443] }]);
  let observedOptions;
  const pinned = await authorizeDestination('example.com', 443, rules, async (_host, options) => {
    observedOptions = options;
    return [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }
    ];
  });
  assert.equal(pinned.address, '93.184.216.34');
  assert.deepEqual(observedOptions, { all: true, verbatim: true });

  await assert.rejects(
    () => authorizeDestination('example.com', 443, rules, async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 }
    ]),
    { code: 'EGRESS_ADDRESS_DENIED' }
  );
  await assert.rejects(
    () => authorizeDestination('example.com', 443, rules, async () => [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: 'fd00::1', family: 6 }
    ]),
    { code: 'EGRESS_ADDRESS_DENIED' }
  );
});

test('DNS rebinding and unlisted redirects cannot be authorized by another answer or host', async () => {
  const rules = normalizeEgressPolicy([{ host: 'allowed.example', ports: [443] }]);
  await assert.rejects(
    () => authorizeDestination('blocked.example', 443, rules, async () => [
      { address: '93.184.216.34', family: 4 }
    ]),
    { code: 'EGRESS_DENIED' }
  );
  await assert.rejects(
    () => authorizeDestination('allowed.example', 443, rules, async () => [
      { address: '127.0.0.1', family: 4 }
    ]),
    { code: 'EGRESS_ADDRESS_DENIED' }
  );
  await assert.rejects(
    () => authorizeDestination('allowed.example', 80, rules, async () => [
      { address: '93.184.216.34', family: 4 }
    ]),
    { code: 'EGRESS_DENIED' }
  );
});

test('DNS errors, empty answers, IP literals and unsupported ports fail closed', async () => {
  const rules = normalizeEgressPolicy([{ host: 'example.com', ports: [443] }]);
  await assert.rejects(() => authorizeDestination('example.com', 443, rules, async () => []),
    { code: 'EGRESS_DNS_FAILED' });
  await assert.rejects(() => authorizeDestination('example.com', 443, rules, async () => {
    throw new Error('resolver offline');
  }), { code: 'EGRESS_DNS_FAILED' });
  await assert.rejects(() => authorizeDestination('127.0.0.1', 443, rules, async () => [
    { address: '127.0.0.1', family: 4 }
  ]), { code: 'EGRESS_DENIED' });
});


test('proxy exposes a loopback health endpoint without granting destination access', async (t) => {
  const server = createEgressProxyServer({ policy: [] });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const response = await fetch('http://127.0.0.1:' + address.port + '/health');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: 'grokbot-egress-proxy' });
  const deniedStatus = await new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port: address.port,
      method: 'GET',
      path: 'http://example.com/'
    }, (denied) => {
      denied.resume();
      resolve(denied.statusCode);
    });
    request.once('error', reject);
    request.end();
  });
  assert.equal(deniedStatus, 403);
});

test('DNS answers are revalidated on every request and malformed or mapped answers fail closed', async () => {
  const rules = normalizeEgressPolicy([{ host: 'example.com', ports: [443] }]);
  let calls = 0;
  const changingLookup = async () => {
    calls += 1;
    return calls === 1
      ? [{ address: '93.184.216.34', family: 4 }]
      : [{ address: '::ffff:7f00:1', family: 6 }];
  };
  assert.equal((await authorizeDestination('example.com', 443, rules, changingLookup)).address, '93.184.216.34');
  await assert.rejects(() => authorizeDestination('example.com', 443, rules, changingLookup),
    { code: 'EGRESS_ADDRESS_DENIED' });
  assert.equal(calls, 2);

  for (const answers of [
    [{ address: '93.184.216.34', family: 6 }],
    [{ address: 'not-an-ip', family: 4 }],
    [{ address: '93.184.216.34' }],
    [null]
  ]) {
    await assert.rejects(() => authorizeDestination('example.com', 443, rules, async () => answers),
      { code: 'EGRESS_ADDRESS_DENIED' });
  }
});

test('DNS timeout fails closed without waiting for an unresponsive resolver', async () => {
  const rules = normalizeEgressPolicy([{ host: 'example.com', ports: [443] }]);
  await assert.rejects(
    () => authorizeDestination('example.com', 443, rules, () => new Promise(() => {}), 15),
    { code: 'EGRESS_DNS_FAILED' }
  );
});

test('redirect targets are independently checked against hostname and port policy', async () => {
  const rules = normalizeEgressPolicy([{ host: 'allowed.example', ports: [80, 443] }]);
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const first = await authorizeDestination('allowed.example', 80, rules, publicLookup);
  assert.equal(first.address, '93.184.216.34');
  await assert.rejects(
    () => authorizeDestination('redirected.example', 443, rules, publicLookup),
    { code: 'EGRESS_DENIED' }
  );
});

test('HTTP redirect targets are independently reauthorized on subsequent proxy requests', async (t) => {
  const policy = normalizeEgressPolicy([{ host: 'allowed.example', ports: [80] }]);
  let upstreamCalls = 0;
  const server = createEgressProxyServer({
    policy,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: (_options, callback) => {
      upstreamCalls += 1;
      const request = new PassThrough();
      request.setTimeout = () => {};
      process.nextTick(() => {
        const response = Readable.from([]);
        response.statusCode = 302;
        response.headers = { location: 'http://blocked.example/escape' };
        callback(response);
      });
      return request;
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const requestProxy = (target) => new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, method: 'GET', path: target,
      headers: { host: new URL(target).host }
    }, (response) => {
      response.resume();
      resolve({ status: response.statusCode, location: response.headers.location });
    });
    request.once('error', reject);
    request.end();
  });
  const redirect = await requestProxy('http://allowed.example/start');
  assert.equal(redirect.status, 302);
  assert.equal(redirect.location, 'http://blocked.example/escape');
  const browserFollow = await requestProxy('http://blocked.example/escape');
  assert.equal(browserFollow.status, 403);
  assert.equal(upstreamCalls, 1, 'the unlisted redirect target must never reach an upstream connector');
});
