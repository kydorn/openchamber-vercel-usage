import http from 'node:http';
import { pathToFileURL } from 'node:url';

const QUOTA_PATH = '/quota';
const DEFAULT_API_BASE = 'https://ai-gateway.vercel.sh';
const PROVIDER_IDS = ['vercel', 'vercel-token-pass'];
const ERROR_MAX = 2000;
const FIVE_HOURS_SECONDS = 5 * 60 * 60;
const REQUEST_TIMEOUT_MS = 10_000;

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const amount = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

const timestamp = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER ? Math.trunc(ms) : null;
};

const usd = (value) => `$${value.toFixed(2)}`;

const usedPercent = (used, limit) => (
  limit > 0 ? Math.max(0, Math.min(100, (used / limit) * 100)) : null
);

const failure = (configured, error) => ({
  ok: false,
  configured,
  error: String(error).slice(0, ERROR_MAX),
  usage: null,
});

export function toQuotaUsage(payload) {
  if (!isRecord(payload)) return failure(true, 'Vercel answered with an unexpected shape.');

  const pass = payload.token_pass;
  if (pass === null || pass === undefined) {
    const balance = amount(payload.balance);
    if (balance !== null && balance > 0) {
      return {
        ok: true,
        configured: true,
        usage: { windows: { credits_balance: { usedPercent: null, valueLabel: usd(balance) } } },
      };
    }
    return failure(true, 'This Vercel team has no active Token Pass and no AI Gateway credits.');
  }
  if (!isRecord(pass)) return failure(true, 'Vercel answered with an unexpected Token Pass shape.');

  const granted = amount(pass.granted);
  const remaining = amount(pass.remaining);
  const rawWindow = isRecord(pass.window) ? pass.window : null;
  const limit = rawWindow ? amount(rawWindow.limit) : null;
  const used = rawWindow ? amount(rawWindow.used) : null;
  const windows = {};

  if (limit !== null && limit > 0 && used !== null) {
    windows['5h'] = {
      usedPercent: usedPercent(used, limit),
      windowSeconds: FIVE_HOURS_SECONDS,
      resetAt: timestamp(rawWindow.resets_at),
    };
  }

  const monthlyResetAt = timestamp(pass.resets_at);
  if (granted !== null && granted > 0 && remaining !== null) {
    const spent = Math.max(0, granted - remaining);
    windows.monthly = {
      usedPercent: usedPercent(spent, granted),
      resetAt: monthlyResetAt,
    };
  } else if (remaining !== null) {
    windows.monthly = {
      usedPercent: null,
      resetAt: monthlyResetAt,
      valueLabel: `${usd(remaining)} remaining`,
    };
  }

  if (Object.keys(windows).length === 0) {
    return failure(true, 'Vercel did not report any usable Token Pass usage.');
  }

  const planLabel = rawWindow === null && granted === 20 ? 'Token Pass Plus' : 'Token Pass';
  const result = { ok: true, configured: true, planLabel, usage: { windows } };
  if (remaining === null && windows.monthly === undefined) {
    result.error = "Vercel couldn't read the monthly Token Pass balance.";
  }
  return result;
}

const bearerOf = (credential) => {
  if (!isRecord(credential)) return '';
  if (credential.type === 'api' && typeof credential.key === 'string') return credential.key.trim();
  if (credential.type === 'oauth' && typeof credential.access === 'string') return credential.access.trim();
  return '';
};

const errorDetail = async (response) => {
  try {
    const body = await response.json();
    const message = isRecord(body)
      ? (isRecord(body.error) ? body.error.message : body.error)
      : null;
    return typeof message === 'string' && message.trim()
      ? `: ${message.trim().slice(0, 200)}`
      : '';
  } catch {
    return '';
  }
};

export async function readUsage(credential, {
  fetchImpl = fetch,
  apiBase = DEFAULT_API_BASE,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (!credential) return failure(false, 'Not configured');

  const bearer = bearerOf(credential);
  if (!bearer) return failure(true, 'OpenCode has no usable Vercel API key for Token Pass usage.');

  let response;
  try {
    response = await fetchImpl(`${apiBase.replace(/\/+$/, '')}/v1/credits`, {
      method: 'GET',
      headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure(true, `Vercel did not answer: ${message}. Check the network and refresh.`);
  }

  if (!response.ok) {
    const detail = await errorDetail(response);
    if (response.status === 401) {
      return failure(true, `Vercel refused the AI Gateway key${detail}. Use a valid AI Gateway API key for the team that owns Token Pass.`);
    }
    if (response.status === 403) {
      return failure(true, `Vercel refused this key for usage${detail}. Token Pass-scoped keys cannot read /v1/credits; use a standard AI Gateway API key.`);
    }
    return failure(true, `Vercel answered ${response.status}${detail}.`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return failure(true, 'Vercel answered with something other than JSON.');
  }
  return toQuotaUsage(payload);
}

export function parseQuotaRequest(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { v, requestId, method, provider, input } = parsed;
  if (v !== 1 || method !== 'usage.read') return null;
  if (typeof requestId !== 'string' || requestId.length === 0) return null;
  if (typeof provider !== 'string' || provider.length === 0) return null;
  if (!isRecord(input) || !isRecord(input.credentials)) return null;
  if (Object.values(input.credentials).some((credential) => !isRecord(credential))) return null;
  return { v, requestId, method, provider, input: { credentials: input.credentials } };
}

const send = (res, status, body) => {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(body));
};

const readBody = (req) => new Promise((resolve, reject) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => resolve(body));
  req.on('error', reject);
});

export function createQuotaServer({ token, apiBase = DEFAULT_API_BASE, fetchImpl = fetch, timeoutMs } = {}) {
  if (typeof token !== 'string' || token.length === 0) throw new Error('A service token is required.');

  return http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      send(res, 401, { error: 'unauthorized' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      send(res, 200, { ok: true });
      return;
    }
    if (req.method !== 'POST' || url.pathname !== QUOTA_PATH) {
      send(res, 404, { error: 'not-found' });
      return;
    }

    readBody(req).then(async (body) => {
      const request = parseQuotaRequest(body);
      if (!request) {
        send(res, 400, { error: 'not a usage call this service understands' });
        return;
      }
      const credential = PROVIDER_IDS
        .map((id) => request.input.credentials[id])
        .find((entry) => entry !== undefined);
      const data = await readUsage(credential, {
        fetchImpl,
        apiBase,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      send(res, 200, { ok: true, data });
    }).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'could not read the request' });
      else res.end();
    });
  });
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
const envPort = process.env.OPENCHAMBER_SERVICE_PORT;
const envToken = process.env.OPENCHAMBER_SERVICE_TOKEN;

if (isMain || envPort !== undefined || envToken !== undefined) {
  const port = Number(envPort);
  const token = envToken ?? '';
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || token.length === 0) {
    console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
    process.exit(1);
  }
  const server = createQuotaServer({
    token,
    apiBase: process.env.VERCEL_AI_GATEWAY_URL || DEFAULT_API_BASE,
  });
  server.on('error', () => process.exit(1));
  server.listen(port, '127.0.0.1');
}
