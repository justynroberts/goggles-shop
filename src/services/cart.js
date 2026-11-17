// MIT License - Copyright (c) fintonlabs.com
// cart: one Redis hash per session, priced from the catalog.
'use strict';

const { makeApp, listen, h, getRedis, call, fault, startChaosPolling, HttpError, sleep, meter } = require('../lib');

const cartSize = meter.createHistogram('cart.items', { description: 'Items in a cart when it is read', unit: '{item}' });

async function maybeFail() {
  const rate = fault('cart.error_rate');
  if (rate > 0 && Math.random() < rate) {
    await sleep(1500 + Math.random() * 1500); // a timeout takes its time before it fails
    throw new HttpError(503, 'redis: command timed out after 1500ms (READONLY replica failover)', 'redis_timeout');
  }
}

async function read(sid) {
  const raw = await getRedis().hgetall(`cart:${sid}`);
  const items = Object.entries(raw).map(([k, v]) => ({ productId: Number(k), ...JSON.parse(v) }));
  const totalCents = items.reduce((s, i) => s + i.priceCents * i.qty, 0);
  return { sid, items, totalCents };
}

const app = makeApp();

app.get('/cart/:sid', h(async (req, res) => {
  await maybeFail();
  const cart = await read(req.params.sid);
  cartSize.record(cart.items.length);
  res.json(cart);
}));

app.post('/cart/:sid/items', h(async (req, res) => {
  await maybeFail();
  const { productId, qty = 1 } = req.body || {};
  if (!productId) throw new HttpError(400, 'productId is required');
  const p = await call('catalog', `/products/${Number(productId)}`);
  const key = `cart:${req.params.sid}`;
  const prev = await getRedis().hget(key, String(p.id));
  const have = prev ? JSON.parse(prev).qty : 0;
  await getRedis().multi()
    .hset(key, String(p.id), JSON.stringify({ name: p.name, priceCents: p.priceCents, qty: have + Math.max(1, Number(qty)) }))
    .expire(key, 3600)
    .exec();
  res.status(201).json(await read(req.params.sid));
}));

app.delete('/cart/:sid', h(async (req, res) => {
  await getRedis().del(`cart:${req.params.sid}`);
  res.json({ ok: true });
}));

startChaosPolling();
listen(app);
