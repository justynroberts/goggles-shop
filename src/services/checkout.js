// MIT License - Copyright (c) fintonlabs.com
// checkout: cart -> stock reservation -> payment -> order row -> queue.
'use strict';

const { makeApp, listen, h, getPool, getRedis, quietly, call, fault, startChaosPolling, HttpError, log, meter, api } = require('../lib');

const orders = meter.createCounter('shop.orders', { description: 'Checkouts by outcome' });
const revenue = meter.createCounter('shop.revenue', { description: 'Revenue from placed orders', unit: 'GBP' });
const orderValue = meter.createHistogram('shop.order.value', { description: 'Order value', unit: 'GBP' });

const COUPONS = { TRAIL10: 0.1, WINTER20: 0.2, CREW15: 0.15 };

// The leak: buffers kept "for retry" that are never released. Only a restart
// (here, the OOM killer at the container's memory limit) gets the memory back.
const retryBuffers = [];

async function migrate() {
  await quietly(() => getPool().query(`
    CREATE TABLE IF NOT EXISTS orders (
      id BIGSERIAL PRIMARY KEY, ref TEXT UNIQUE NOT NULL, sid TEXT NOT NULL, email TEXT,
      total_cents INT NOT NULL, coupon TEXT, charge_id TEXT, status TEXT NOT NULL DEFAULT 'paid',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), shipped_at TIMESTAMPTZ);
    CREATE TABLE IF NOT EXISTS order_items (
      order_id BIGINT REFERENCES orders(id), product_id INT NOT NULL, qty INT NOT NULL, price_cents INT NOT NULL)`));
}

const app = makeApp();

app.post('/checkout', h(async (req, res) => {
  const { sid, email, card, coupon } = req.body || {};
  if (!sid) throw new HttpError(400, 'sid is required');
  if (fault('checkout.leak')) retryBuffers.push(Buffer.alloc(2 * 1024 * 1024, 1));

  const cart = await call('cart', `/cart/${encodeURIComponent(sid)}`);
  if (!cart.items.length) throw new HttpError(400, 'cart is empty', 'empty_cart');

  let discount = 0;
  if (coupon) {
    discount = COUPONS[String(coupon).toUpperCase()];
    if (discount == null) throw new HttpError(400, `coupon ${coupon} is not valid`, 'bad_coupon');
  }

  for (const item of cart.items) {
    await call('catalog', `/products/${item.productId}/reserve`, { method: 'POST', body: { qty: item.qty } });
  }

  const totalCents = Math.round(cart.totalCents * (1 - discount));
  const ref = `RL-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  api.trace.getActiveSpan()?.setAttributes({ 'order.ref': ref, 'order.total_cents': totalCents, 'order.items': cart.items.length });

  let charge;
  try {
    charge = await call('payments', '/charge', { method: 'POST', body: { amountCents: totalCents, card, orderRef: ref }, timeoutMs: 8000 });
  } catch (err) {
    orders.add(1, { outcome: err.status === 402 ? 'declined' : 'payment_error' });
    throw err;
  }

  const db = await getPool().connect();
  let orderId;
  try {
    await db.query('BEGIN');
    const { rows } = await db.query(
      'INSERT INTO orders (ref, sid, email, total_cents, coupon, charge_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [ref, sid, email, totalCents, coupon || null, charge.chargeId]);
    orderId = rows[0].id;
    for (const i of cart.items) {
      await db.query('INSERT INTO order_items (order_id, product_id, qty, price_cents) VALUES ($1,$2,$3,$4)',
        [orderId, i.productId, i.qty, i.priceCents]);
    }
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }

  // Hand the order to fulfilment, carrying the trace context in the message.
  const carrier = {};
  api.propagation.inject(api.context.active(), carrier);
  await getRedis().xadd('orders', '*', 'ref', ref, 'id', String(orderId), 'email', email || '', 'traceparent', carrier.traceparent || '');
  await call('cart', `/cart/${encodeURIComponent(sid)}`, { method: 'DELETE' });

  orders.add(1, { outcome: 'placed', coupon: coupon ? 'yes' : 'no' });
  revenue.add(totalCents / 100);
  orderValue.record(totalCents / 100);
  log.info({ ref, orderId, totalCents, items: cart.items.length }, 'order placed');
  res.status(201).json({ ref, orderId, totalCents, status: 'paid' });
}));

app.get('/orders/:ref', h(async (req, res) => {
  const { rows } = await getPool().query('SELECT ref, total_cents, status, created_at, shipped_at FROM orders WHERE ref = $1', [req.params.ref]);
  if (!rows[0]) throw new HttpError(404, `no order ${req.params.ref}`, 'not_found');
  res.json(rows[0]);
}));

// Leak cleared only by restart; but stop growing once the fault is cleared.
setInterval(() => {
  const mb = Math.round(process.memoryUsage().rss / 1048576);
  if (retryBuffers.length) log.warn({ rssMb: mb, retained: retryBuffers.length }, 'retry buffers retained');
}, 30000).unref();

(async () => {
  for (let i = 0; ; i++) {
    try { await migrate(); break; } catch (err) {
      log.warn({ err: err.message }, 'waiting for postgres');
      await new Promise((r) => setTimeout(r, Math.min(10000, 1000 * (i + 1))));
    }
  }
  startChaosPolling();
  listen(app);
})();
