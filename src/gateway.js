// OpenAI-style chat gateway: API-key auth, per-key rate limits, and routing across model backends.
import http from 'node:http';

export class TokenBucket {
  constructor(capacity, refillPerSec, now = () => Date.now()) {
    this.capacity = capacity;
    this.refill = refillPerSec;
    this.now = now;
    this.tokens = capacity;
    this.last = now();
  }
  take(n = 1) {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.last) / 1000) * this.refill);
    this.last = t;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

// Backends are objects {name, models, handler(request) -> Promise<{text}>}.
export class Router {
  constructor(backends, { failureThreshold = 3, cooldownMs = 10_000, now = () => Date.now() } = {}) {
    this.backends = backends.map((b) => ({ ...b, inflight: 0, failures: 0, downUntil: 0 }));
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
  }

  candidates(model) {
    const t = this.now();
    return this.backends
      .filter((b) => b.models.includes(model) && b.downUntil <= t)
      .sort((a, b) => a.inflight - b.inflight);
  }

  async complete(request) {
    const list = this.candidates(request.model);
    if (!list.length) {
      const err = new Error(`no healthy backend for model '${request.model}'`);
      err.status = 503;
      throw err;
    }
    let lastErr;
    for (const b of list) {
      b.inflight++;
      try {
        const out = await b.handler(request);
        b.failures = 0;
        return { ...out, backend: b.name };
      } catch (e) {
        lastErr = e;
        if (++b.failures >= this.failureThreshold) {
          b.downUntil = this.now() + this.cooldownMs;
          b.failures = 0;
        }
      } finally {
        b.inflight--;
      }
    }
    const err = new Error(`all backends failed: ${lastErr?.message}`);
    err.status = 502;
    throw err;
  }
}

export function createGateway({ keys, router, ratePerMin = 60, now = () => Date.now() }) {
  const buckets = new Map();
  const usage = new Map();
  const send = (res, code, body, headers = {}) => {
    res.writeHead(code, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });

    const key = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!keys.has(key)) return send(res, 401, { error: 'invalid API key' });

    if (!buckets.has(key)) buckets.set(key, new TokenBucket(ratePerMin, ratePerMin / 60, now));
    if (!buckets.get(key).take()) return send(res, 429, { error: 'rate limit exceeded' }, { 'retry-after': '1' });

    if (req.method === 'GET' && url.pathname === '/v1/usage') {
      return send(res, 200, usage.get(key) ?? { requests: 0, promptChars: 0 });
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat') {
      let body = '';
      for await (const c of req) { body += c; if (body.length > 1e6) return send(res, 413, { error: 'too large' }); }
      let payload;
      try { payload = JSON.parse(body); } catch { return send(res, 400, { error: 'invalid JSON' }); }
      if (!payload.model || !Array.isArray(payload.messages) || !payload.messages.length) {
        return send(res, 400, { error: 'model and messages are required' });
      }
      try {
        const out = await router.complete(payload);
        const u = usage.get(key) ?? { requests: 0, promptChars: 0 };
        u.requests++;
        u.promptChars += payload.messages.reduce((n, m) => n + String(m.content).length, 0);
        usage.set(key, u);
        return send(res, 200, { model: payload.model, backend: out.backend, text: out.text });
      } catch (e) {
        return send(res, e.status ?? 500, { error: e.message });
      }
    }
    send(res, 404, { error: 'not found' });
  });
  return server;
}
