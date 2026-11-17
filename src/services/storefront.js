// MIT License - Copyright (c) fintonlabs.com
// storefront: the public edge. Fans out to catalog, cart and checkout, and
// owns the chaos controls.
'use strict';

const crypto = require('node:crypto');
const { makeApp, listen, h, call, getRedis, FAULTS, fault, startChaosPolling, HttpError, log } = require('../lib');

const app = makeApp();

app.use((req, _res, next) => {
  const ms = fault('storefront.cpu_ms');
  if (ms > 0 && req.path.startsWith('/api/')) {
    const until = Date.now() + ms;
    while (Date.now() < until) crypto.createHash('sha256').update(String(Math.random())).digest();
  }
  next();
});

app.get('/', (_req, res) => res.json({
  shop: 'Ridgeline Outfitters (a demo shop that exists to generate telemetry for Goggles)',
  api: ['GET /api/products?category=', 'GET /api/products/:id', 'GET /api/search?q=', 'GET /api/cart/:sid',
    'POST /api/cart/:sid/items', 'POST /api/checkout', 'GET /api/orders/:ref'],
  chaos: 'GET /admin/chaos lists faults; POST /admin/chaos {fault, value, minutes} with header x-chaos-token',
}));

app.get('/api/products', h(async (req, res) => {
  const q = req.query.category ? `?category=${encodeURIComponent(req.query.category)}` : '';
  res.json(await call('catalog', `/products${q}`));
}));

app.get('/api/products/:id', h(async (req, res) => {
  const id = encodeURIComponent(req.params.id);
  const [product, related] = await Promise.all([
    call('catalog', `/products/${id}`),
    call('catalog', `/products/${id}/related`).catch(() => ({ products: [] })), // degrade, don't fail
  ]);
  res.json({ ...product, related: related.products });
}));

app.get('/api/search', h(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) throw new HttpError(400, 'q is required');
  res.json(await call('catalog', `/products?q=${encodeURIComponent(q)}`));
}));

app.get('/api/cart/:sid', h(async (req, res) => res.json(await call('cart', `/cart/${encodeURIComponent(req.params.sid)}`))));

app.post('/api/cart/:sid/items', h(async (req, res) => {
  res.status(201).json(await call('cart', `/cart/${encodeURIComponent(req.params.sid)}/items`, { method: 'POST', body: req.body }));
}));

app.post('/api/checkout', h(async (req, res) => {
  res.status(201).json(await call('checkout', '/checkout', { method: 'POST', body: req.body, timeoutMs: 15000 }));
}));

app.get('/api/orders/:ref', h(async (req, res) => res.json(await call('checkout', `/orders/${encodeURIComponent(req.params.ref)}`))));

// ---------------------------------------------------------------- chaos
const TOKEN = process.env.CHAOS_TOKEN || '';
function guard(req) {
  const given = Buffer.from(String(req.get('x-chaos-token') || ''));
  const want = Buffer.from(TOKEN);
  if (!TOKEN || given.length !== want.length || !crypto.timingSafeEqual(given, want)) throw new HttpError(401, 'x-chaos-token required');
}

app.get('/admin/chaos', h(async (_req, res) => {
  const names = Object.keys(FAULTS);
  const r = getRedis();
  const out = {};
  for (const n of names) {
    const [v, ttl] = await Promise.all([r.get(`chaos:${n}`), r.ttl(`chaos:${n}`)]);
    out[n] = { help: FAULTS[n], active: v != null, value: v == null ? null : Number(v), secondsLeft: v == null ? null : ttl };
  }
  res.json(out);
}));

app.post('/admin/chaos', h(async (req, res) => {
  guard(req);
  const { fault: name, value = 1, minutes = 10 } = req.body || {};
  if (!FAULTS[name]) throw new HttpError(400, `unknown fault; one of ${Object.keys(FAULTS).join(', ')}`);
  const secs = Math.round(Math.max(0.5, Math.min(Number(minutes) || 10, 240)) * 60);
  await getRedis().set(`chaos:${name}`, String(Number(value)), 'EX', secs);
  log.warn({ fault: name, value, minutes: secs / 60, by: req.get('x-chaos-by') || 'api' }, 'chaos fault injected');
  res.json({ ok: true, fault: name, value: Number(value), seconds: secs });
}));

app.delete('/admin/chaos', h(async (req, res) => {
  guard(req);
  const names = req.body?.fault ? [req.body.fault] : Object.keys(FAULTS);
  await getRedis().del(...names.map((n) => `chaos:${n}`));
  log.warn({ faults: names }, 'chaos cleared');
  res.json({ ok: true, cleared: names });
}));

startChaosPolling();
listen(app);
