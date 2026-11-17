// MIT License - Copyright (c) fintonlabs.com
// catalog: products in Postgres, read through a Redis cache.
'use strict';

const { makeApp, listen, h, getPool, getRedis, quietly, fault, startChaosPolling, HttpError, log, meter } = require('../lib');

const CATEGORIES = {
  outerwear: ['Storm Shell Jacket', 'Ridge Down Parka', 'Fell Softshell', 'Packable Windbreaker', 'Alpine Insulated Vest', 'Trail Rain Poncho', 'Summit Hardshell', 'Merino Hoodie'],
  footwear: ['Scree Approach Shoe', 'Ridgeline Hiking Boot', 'Trail Runner 4', 'Winter Mountaineer', 'Camp Slide', 'Gaiter Pair', 'Waterproof Mid Boot', 'Fellrunner Lite'],
  packs: ['Daypack 22L', 'Expedition 65L', 'Hydration Vest 8L', 'Roll-top Dry Bag 30L', 'Summit Pack 35L', 'Hip Pack 3L', 'Travel Duffel 70L', 'Kids Pack 12L'],
  camping: ['Two-Person Tent', 'Ultralight Bivy', 'Down Sleeping Bag -5C', 'Inflatable Mat', 'Titanium Stove', 'Camp Kettle 1L', 'Folding Chair', 'Headtorch 400lm'],
  climbing: ['Dynamic Rope 60m', 'Harness Pro', 'Locking Carabiner', 'Belay Device', 'Chalk Bag', 'Climbing Helmet', 'Quickdraw Set', 'Bouldering Pad'],
  accessories: ['Trekking Poles', 'Merino Socks 3-pack', 'Insulated Bottle', 'Map Case', 'Buff Neck Gaiter', 'Fleece Gloves', 'Sunglasses Cat 3', 'First Aid Kit'],
};

const cacheReads = meter.createCounter('catalog.cache.reads', { description: 'Product cache lookups by result' });

async function migrate() {
  const db = getPool();
  await quietly(async () => {
    await db.query(`CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY, sku TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      category TEXT NOT NULL, price_cents INT NOT NULL, stock INT NOT NULL)`);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM products');
    if (rows[0].n > 0) return;
    let i = 0;
    for (const [cat, names] of Object.entries(CATEGORIES)) {
      for (const name of names) {
        i++;
        const price = Math.round((15 + Math.random() * 320) * 100) - 1;
        await db.query('INSERT INTO products (sku, name, category, price_cents, stock) VALUES ($1,$2,$3,$4,$5)',
          [`RL-${cat.slice(0, 3).toUpperCase()}-${String(i).padStart(3, '0')}`, name, cat, price, 40 + Math.floor(Math.random() * 160)]);
      }
    }
    log.info({ products: i }, 'catalog seeded');
  });
}

async function query(sql, params) {
  const slow = fault('catalog.slow_db');
  // The slow-database fault: the query itself waits, as it would behind a lock.
  if (slow > 0) sql = sql.replace(/^SELECT /, `SELECT pg_sleep(${Math.min(slow, 10) * (0.5 + Math.random())})::text AS _wait, `);
  return getPool().query(sql, params);
}

async function cached(key, ttl, load) {
  if (!fault('catalog.cache_off')) {
    const hit = await getRedis().get(key);
    if (hit) { cacheReads.add(1, { result: 'hit' }); return JSON.parse(hit); }
  }
  cacheReads.add(1, { result: 'miss' });
  const value = await load();
  if (value != null) await getRedis().set(key, JSON.stringify(value), 'EX', ttl);
  return value;
}

const shape = (r) => ({ id: r.id, sku: r.sku, name: r.name, category: r.category, priceCents: r.price_cents, stock: r.stock });

const app = makeApp();

app.get('/products', h(async (req, res) => {
  const { category, q } = req.query;
  if (q) {
    const { rows } = await query('SELECT * FROM products WHERE name ILIKE $1 ORDER BY name LIMIT 20', [`%${String(q).slice(0, 40)}%`]);
    return res.json({ products: rows.map(shape) });
  }
  const products = await cached(`products:${category || 'all'}`, 30, async () => {
    const { rows } = category
      ? await query('SELECT * FROM products WHERE category = $1 ORDER BY id', [category])
      : await query('SELECT * FROM products ORDER BY id');
    return rows.map(shape);
  });
  res.json({ products });
}));

app.get('/products/:id', h(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) throw new HttpError(400, 'product id must be a number');
  const product = await cached(`product:${id}`, 60, async () => {
    const { rows } = await query('SELECT * FROM products WHERE id = $1', [id]);
    return rows[0] ? shape(rows[0]) : null;
  });
  if (!product) throw new HttpError(404, `no product ${id}`, 'not_found');
  res.json(product);
}));

app.get('/products/:id/related', h(async (req, res) => {
  const { rows } = await query(
    `SELECT p.* FROM products p JOIN products me ON me.id = $1
     WHERE p.category = me.category AND p.id <> me.id ORDER BY random() LIMIT 4`, [Number(req.params.id)]);
  res.json({ products: rows.map(shape) });
}));

app.post('/products/:id/reserve', h(async (req, res) => {
  const qty = Math.max(1, Number(req.body?.qty) || 1);
  const { rows } = await getPool().query(
    'UPDATE products SET stock = stock - $2 WHERE id = $1 AND stock >= $2 RETURNING stock', [Number(req.params.id), qty]);
  if (!rows[0]) throw new HttpError(409, `product ${req.params.id} is out of stock`, 'out_of_stock');
  await getRedis().del(`product:${req.params.id}`);
  res.json({ ok: true, stock: rows[0].stock });
}));

// The warehouse restocks anything running low, every minute.
setInterval(() => {
  getPool().query('UPDATE products SET stock = 100 + floor(random()*150)::int WHERE stock < 8 RETURNING id')
    .then(({ rows }) => rows.length && log.info({ restocked: rows.map((r) => r.id) }, 'restocked low items'))
    .catch((err) => log.warn({ err: err.message }, 'restock failed'));
}, 60000).unref();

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
