import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import http from 'node:http';

import { parseManifestJson, quotaProviderSchemasV1 as schemas } from '@openchamber/sdk/schemas';

import { createQuotaServer, readUsage, toQuotaUsage } from '../service/main.js';

const RESET_MONTH = '2027-01-01T00:00:00.000Z';
const RESET_WINDOW = '2026-12-19T10:00:00.000Z';

const passWithWindow = {
  balance: '95.50',
  total_used: '4.50',
  token_pass: {
    granted: '5',
    remaining: '3.75',
    resets_at: RESET_MONTH,
    window: {
      limit: '1',
      used: '0.25',
      started_at: '2026-12-19T05:00:00.000Z',
      resets_at: RESET_WINDOW,
    },
  },
};

const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

const close = (server) => new Promise((resolve) => server.close(() => resolve()));

const startUpstream = async (handler) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    handler(req, res);
  });
  const port = await listen(server);
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () => close(server),
  };
};

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

describe('Vercel Token Pass usage mapping', () => {
  test('maps the 5-hour window and monthly allowance in OpenChamber window order', () => {
    const result = toQuotaUsage(passWithWindow);
    expect(result.planLabel).toBe('Token Pass');
    expect(Object.keys(result.usage.windows)).toEqual(['5h', 'monthly']);
    expect(result.usage.windows['5h']).toEqual({
      usedPercent: 25,
      windowSeconds: 18_000,
      resetAt: Date.parse(RESET_WINDOW),
    });
    expect(result.usage.windows.monthly).toEqual({
      usedPercent: 25,
      resetAt: Date.parse(RESET_MONTH),
    });
    expect(result.usage.windows.monthly.value).toBeUndefined();
    expect(schemas.data['usage.read'].parse(result)).toEqual(result);
  });

  test('Token Pass Plus has no 5-hour row', () => {
    const result = toQuotaUsage({
      token_pass: { granted: '20', remaining: '12.50', resets_at: RESET_MONTH, window: null },
    });
    expect(result.planLabel).toBe('Token Pass Plus');
    expect(Object.keys(result.usage.windows)).toEqual(['monthly']);
    expect(result.usage.windows.monthly).toEqual({
      usedPercent: 37.5,
      resetAt: Date.parse(RESET_MONTH),
    });
  });

  test('a response without granted still shows the documented monthly balance', () => {
    const result = toQuotaUsage({
      token_pass: {
        remaining: '12.34',
        resets_at: RESET_MONTH,
        window: { limit: '4.00', used: '1.25', resets_at: RESET_WINDOW },
      },
    });
    expect(result.planLabel).toBe('Token Pass');
    expect(result.usage.windows['5h'].usedPercent).toBe(31.25);
    expect(result.usage.windows.monthly).toEqual({
      usedPercent: null,
      resetAt: Date.parse(RESET_MONTH),
      valueLabel: '$12.34 remaining',
    });
    expect(schemas.data['usage.read'].parse(result)).toEqual(result);
  });

  test('an inactive 5-hour window reads as 0 spent with no reset time', () => {
    const result = toQuotaUsage({
      token_pass: {
        granted: '5',
        remaining: '5',
        resets_at: RESET_MONTH,
        window: { limit: '1', used: '0', started_at: null, resets_at: null },
      },
    });
    expect(result.usage.windows['5h']).toEqual({
      usedPercent: 0,
      windowSeconds: 18_000,
      resetAt: null,
    });
    expect(result.usage.windows.monthly.usedPercent).toBe(0);
  });

  test('an unreadable monthly balance keeps the usable 5-hour row and says what failed', () => {
    const result = toQuotaUsage({
      token_pass: {
        granted: '5',
        remaining: null,
        resets_at: RESET_MONTH,
        window: { limit: '1', used: '0.25', resets_at: RESET_WINDOW },
      },
    });
    expect(result.ok).toBe(true);
    expect(Object.keys(result.usage.windows)).toEqual(['5h']);
    expect(result.error).toContain('monthly');
    expect(schemas.data['usage.read'].parse(result)).toEqual(result);
  });

  test('no Token Pass with AI Gateway credits shows the balance row without a percentage', () => {
    const result = toQuotaUsage({ balance: '38.57', total_used: '4.50', token_pass: null });
    expect(result).toEqual({
      ok: true,
      configured: true,
      usage: { windows: { credits_balance: { usedPercent: null, valueLabel: '$38.57' } } },
    });
    expect(result.planLabel).toBeUndefined();
    expect(schemas.data['usage.read'].parse(result)).toEqual(result);

    const missingPass = toQuotaUsage({ balance: '2.50' });
    expect(missingPass).toEqual({
      ok: true,
      configured: true,
      usage: { windows: { credits_balance: { usedPercent: null, valueLabel: '$2.50' } } },
    });
  });

  test('no pass, no usable numbers and malformed shapes are reported, never zero-filled', () => {
    expect(toQuotaUsage({ balance: '5', token_pass: null })).toEqual({
      ok: true,
      configured: true,
      usage: { windows: { credits_balance: { usedPercent: null, valueLabel: '$5.00' } } },
    });
    for (const payload of [
      { balance: '0', token_pass: null },
      { balance: null, token_pass: null },
      { token_pass: null },
    ]) {
      expect(toQuotaUsage(payload)).toMatchObject({
        ok: false,
        configured: true,
        usage: null,
        error: expect.stringContaining('no active Token Pass'),
      });
    }
    expect(toQuotaUsage({ token_pass: { granted: '5', remaining: null, window: null } })).toMatchObject({
      ok: false,
      configured: true,
      usage: null,
    });
    expect(toQuotaUsage({ token_pass: { window: { limit: '0', used: '0' } } })).toMatchObject({
      ok: false,
      configured: true,
      usage: null,
    });
    expect(toQuotaUsage({ token_pass: 'yes' })).toMatchObject({ ok: false, configured: true, usage: null });
    expect(toQuotaUsage(null)).toMatchObject({ ok: false, configured: true, usage: null });
    expect(schemas.data['usage.read'].parse(toQuotaUsage({ token_pass: null }))).toMatchObject({ ok: false });
  });
});

describe('quota service over HTTP', () => {
  let reply = { status: 200, body: passWithWindow };
  let upstream;

  beforeAll(async () => {
    upstream = await startUpstream((req, res) => {
      if (req.method !== 'GET' || req.url !== '/v1/credits') {
        json(res, 404, { error: 'not found' });
        return;
      }
      if (reply.body instanceof Error) {
        req.socket.destroy();
        return;
      }
      json(res, reply.status, reply.body);
    });
  });

  afterAll(async () => {
    await upstream?.close();
  });

  const withService = async (run) => {
    const token = 'service-token';
    const server = createQuotaServer({ token, apiBase: upstream.base });
    const port = await listen(server);
    const origin = `http://127.0.0.1:${port}`;
    const read = async (credentials, overrides = {}) => {
      const response = await fetch(`${origin}/quota`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          requestId: 'req-1',
          method: 'usage.read',
          provider: 'ext-vercel-ai-gateway',
          input: { credentials },
          ...overrides,
        }),
      });
      return response;
    };
    try {
      await run({ origin, token, read });
    } finally {
      await close(server);
    }
  };

  const readResult = async (read, credentials) => {
    const response = await read(credentials);
    expect(response.status).toBe(200);
    const envelope = schemas.envelope.parse(await response.json());
    if (!envelope.ok) throw new Error(envelope.error.message);
    return schemas.data['usage.read'].parse(envelope.data);
  };

  test('reads /v1/credits with the OpenCode Vercel key and answers in the host schema', async () => {
    reply = { status: 200, body: passWithWindow };
    const before = upstream.requests.length;
    await withService(async ({ read }) => {
      const result = await readResult(read, { vercel: { type: 'api', key: 'vck_standard' } });
      expect(result).toMatchObject({ ok: true, configured: true, planLabel: 'Token Pass' });
      expect(result.usage.windows['5h'].usedPercent).toBe(25);
      expect(result.usage.windows.monthly.usedPercent).toBe(25);

      const oauth = await readResult(read, {
        vercel: { type: 'oauth', access: 'oauth-access', refresh: 'r', expires: Date.now() + 60_000 },
      });
      expect(oauth.ok).toBe(true);

      const pluginProvider = await readResult(read, {
        'vercel-token-pass': { type: 'api', key: 'vck_plugin' },
      });
      expect(pluginProvider.ok).toBe(true);
    });
    const calls = upstream.requests.slice(before);
    expect(calls.map((entry) => entry.authorization)).toEqual([
      'Bearer vck_standard',
      'Bearer oauth-access',
      'Bearer vck_plugin',
    ]);
    expect(calls.every((entry) => entry.method === 'GET' && entry.url === '/v1/credits')).toBe(true);
  });

  test('a missing or unusable credential is not configured, not a provider failure', async () => {
    await withService(async ({ read }) => {
      expect(await readResult(read, {})).toEqual({
        ok: false,
        configured: false,
        error: 'Not configured',
        usage: null,
      });
      expect(await readResult(read, { vercel: { type: 'api', key: '  ' } })).toMatchObject({
        ok: false,
        configured: true,
        usage: null,
      });
    });
  });

  test('Vercel refusals, server errors and non-JSON answers reach the card as errors', async () => {
    await withService(async ({ read }) => {
      const credentials = { vercel: { type: 'api', key: 'vck_test' } };

      reply = { status: 401, body: { error: { message: 'Invalid API key' } } };
      expect(await readResult(read, credentials)).toMatchObject({
        ok: false,
        configured: true,
        usage: null,
        error: expect.stringContaining('refused the AI Gateway key: Invalid API key'),
      });

      reply = { status: 403, body: { error: { message: 'Forbidden' } } };
      expect(await readResult(read, credentials)).toMatchObject({
        ok: false,
        configured: true,
        usage: null,
        error: expect.stringContaining('Token Pass-scoped keys cannot read /v1/credits'),
      });

      reply = { status: 503, body: { error: 'upstream unavailable' } };
      const unavailable = await readResult(read, credentials);
      expect(unavailable.error).toContain('Vercel answered 503: upstream unavailable');
      expect(schemas.data['usage.read'].parse(unavailable)).toEqual(unavailable);

      reply = { status: 200, body: '<html>oops</html>' };
      expect(await readResult(read, credentials)).toMatchObject({
        ok: false,
        configured: true,
        error: 'Vercel answered with something other than JSON.',
      });

      reply = { status: 200, body: { balance: '1', token_pass: null } };
      expect(await readResult(read, credentials)).toEqual({
        ok: true,
        configured: true,
        usage: { windows: { credits_balance: { usedPercent: null, valueLabel: '$1.00' } } },
      });
    });
  });

  test('a network failure is reported without leaking the key', async () => {
    const result = await readUsage(
      { type: 'api', key: 'vck_secret_value' },
      { fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } },
    );
    expect(result).toMatchObject({
      ok: false,
      configured: true,
      usage: null,
      error: expect.stringContaining('Vercel did not answer: connect ECONNREFUSED'),
    });
    expect(JSON.stringify(result)).not.toContain('vck_secret_value');
  });

  test('refuses a caller without the bearer, wrong routes and bodies that are not usage.read', async () => {
    await withService(async ({ origin, token, read }) => {
      expect((await fetch(`${origin}/quota`, { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await fetch(`${origin}/health`)).status).toBe(401);
      const health = await fetch(`${origin}/health`, { headers: { authorization: `Bearer ${token}` } });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });

      expect((await fetch(`${origin}/other`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
      expect((await read({}, { v: 2 })).status).toBe(400);
      expect((await read({}, { method: 'something.else' })).status).toBe(400);
      expect((await read({})).status).toBe(200);
      const badJson = await fetch(`${origin}/quota`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: '{',
      });
      expect(badJson.status).toBe(400);
      const badCredentials = await read({ vercel: 'not-an-object' });
      expect(badCredentials.status).toBe(400);
    });
  });
});

describe('extension manifest', () => {
  test('parses as a quota provider extension on OpenChamber 2.6.0 and newer', () => {
    const manifestText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = parseManifestJson(manifestText, { hostVersion: '2.10.0' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.version).toBe('1.0.1');
    expect(parsed.manifest.contributes.panel).toMatchObject({
      id: 'vercel-ai-gateway',
      name: 'Vercel AI Gateway usage tracker',
      icon: 'icon.svg',
    });
    const icon = readFileSync(new URL('../icon.svg', import.meta.url), 'utf8');
    expect(icon).toContain('viewBox="0 0 32 32"');
    expect(icon).toContain('d="m16 6 12 20H4Z"');
    expect(parsed.manifest.contributes.service).toMatchObject({
      entry: 'service/main.js',
      runtime: 'host',
      provides: ['quota'],
    });
    expect(parsed.manifest.contributes.quota).toEqual({ providers: ['vercel', 'vercel-token-pass'] });
    expect(parseManifestJson(manifestText, { hostVersion: '2.5.9' })).toMatchObject({
      ok: false,
      code: 'host-too-old',
    });
  });
});
