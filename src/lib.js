// MIT License - Copyright (c) fintonlabs.com
'use strict';

const express = require('express');
const pino = require('pino');
const Redis = require('ioredis');
const { Pool } = require('pg');
const api = require('@opentelemetry/api');
const { suppressTracing } = require('@opentelemetry/core');

const SERVICE = process.env.OTEL_SERVICE_NAME || process.env.SERVICE || 'shop';
const PORT = Number(process.env.PORT || 8080);

const log = pino({ base: { service: SERVICE }, level: process.env.LOG_LEVEL || 'info' });
const tracer = api.trace.getTracer('ridgeline-shop');
const meter = api.metrics.getMeter('ridgeline-shop');

let redis;
function getRedis() {
  if (!redis) {
    redis = new Redis(process.env.REDIS_URL || 'redis://redis:6379', { maxRetriesPerRequest: 2 });
    redis.on('error', (err) => log.warn({ err: err.message }, 'redis error'));
  }
  return redis;
}

let pool;
function getPool() {
  if (!pool) {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
    pool.on('error', (err) => log.warn({ err: err.message }, 'postgres pool error'));
  }
  return pool;
}

/** Run fn without producing spans: housekeeping should not drown the traces. */
function quietly(fn) {
  return api.context.with(suppressTracing(api.context.active()), fn);
}

// ---------------------------------------------------------------------------
// Chaos: faults are Redis keys "chaos:<fault>" with a TTL, so every incident
// heals itself. Each service polls the ones it cares about every two seconds.
// ---------------------------------------------------------------------------
const FAULTS = {
  'catalog.slow_db': 'seconds added to every product query (pg_sleep), e.g. 0.8',
  'catalog.cache_off': '1 = bypass the Redis product cache, so every read hits Postgres',
  'cart.error_rate': 'fraction of cart calls that fail with a Redis timeout, e.g. 0.3',
  'payments.error_rate': 'fraction of charges the gateway rejects with 502, e.g. 0.4',
  'payments.latency_ms': 'extra gateway latency in ms, e.g. 2500',
  'checkout.leak': '1 = leak about 2 MB per checkout until the container is OOM-killed',
  'fulfilment.stall': '1 = the worker stops consuming, so the order queue backs up',
  'storefront.cpu_ms': 'busy-loop this many ms on every storefront request, e.g. 40',
};
const chaos = {};
async function pollChaos() {
  const names = Object.keys(FAULTS);
  try {
    const values = await quietly(() => getRedis().mget(names.map((n) => `chaos:${n}`)));
    names.forEach((n, i) => {
      const v = values[i] == null ? 0 : Number(values[i]);
      if ((chaos[n] || 0) !== v) log.warn({ fault: n, value: v }, v ? 'chaos fault active' : 'chaos fault cleared');
      chaos[n] = v;
    });
  } catch {
    /* Redis down is itself an incident; the services report it on real calls. */
  }
}
function startChaosPolling() {
  pollChaos();
  setInterval(pollChaos, 2000).unref();
}
const fault = (name) => chaos[name] || 0;

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Call another service. Non-2xx becomes an HttpError carrying the status. */
async function call(service, path, { method = 'GET', body, timeoutMs = 5000 } = {}) {
  const res = await fetch(`http://${service}:8080${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) throw new HttpError(res.status, data?.error || `${service} answered ${res.status}`, data?.code);
  return data;
}

function makeApp() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));
  app.get('/health', (_req, res) => res.json({ ok: true, service: SERVICE }));
  return app;
}

/** Wrap async handlers so a thrown error reaches the error handler. */
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function listen(app) {
  app.use((req, res) => res.status(404).json({ error: `no route for ${req.method} ${req.path}` }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    const status = err.status || (err.name === 'TimeoutError' ? 504 : 500);
    const span = api.trace.getActiveSpan();
    if (status >= 500) {
      span?.recordException(err);
      span?.setStatus({ code: api.SpanStatusCode.ERROR, message: err.message });
      log.error({ err: err.message, status, path: req.path }, 'request failed');
    } else {
      log.info({ status, path: req.path, reason: err.message }, 'request rejected');
    }
    res.status(status).json({ error: err.message, code: err.code });
  });
  app.listen(PORT, () => log.info({ port: PORT }, `${SERVICE} listening`));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Lognormal latency: real latency has a long right tail, not a bell curve. */
function lognormal(median, sigma) {
  const u1 = Math.max(1e-9, Math.random());
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * Math.random());
  return median * Math.exp(sigma * z);
}

module.exports = {
  SERVICE, log, tracer, meter, api, getRedis, getPool, quietly,
  FAULTS, startChaosPolling, fault, HttpError, call, makeApp, h, listen, sleep, lognormal,
};
