// MIT License - Copyright (c) fintonlabs.com
// loadgen: simulated shoppers. Not instrumented (OTEL_SDK_DISABLED), so traces
// start at the storefront the way real browser traffic would.
//
// Traffic follows the UK day: quiet overnight, a lunchtime bump, an evening
// peak, weekends a little lighter, plus an occasional flash sale. With
// CHAOS_AUTO=1 it also injects a random fault every hour or two, so there is
// always something for anomaly detection and alerting to find.
'use strict';

const BASE = process.env.SHOP_URL || 'http://storefront:8080';
const PEAK_RPS = Number(process.env.LOADGEN_PEAK_RPS || 8);
const MIN_RPS = Number(process.env.LOADGEN_MIN_RPS || 1.5);
const CHAOS_AUTO = process.env.CHAOS_AUTO === '1';
const TOKEN = process.env.CHAOS_TOKEN || '';

const log = (msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), service: 'loadgen', msg, ...extra }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];
const chance = (p) => Math.random() < p;

const CATEGORIES = ['outerwear', 'footwear', 'packs', 'camping', 'climbing', 'accessories'];
const SEARCHES = ['jacket', 'boot', 'tent', 'rope', 'pack', 'merino', 'stove', 'gloves', 'helmet', 'down', 'waterproof', 'kids', 'xyzzy'];
const AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
];
const CARDS = [
  { brand: 'visa', number: '4242424242424242' }, { brand: 'mastercard', number: '5555555555554444' },
  { brand: 'amex', number: '378282246310005' }, { brand: 'visa', number: '4000000000000002' },
];

let productIds = [];
const stats = { requests: 0, errors: 0, orders: 0 };

async function req(method, path, body, ua) {
  stats.requests++;
  try {
    const res = await fetch(BASE + path, {
      method, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', 'user-agent': ua },
    });
    const data = await res.json().catch(() => null);
    if (res.status >= 500) stats.errors++;
    return { status: res.status, data };
  } catch {
    stats.errors++;
    return { status: 0, data: null };
  }
}

/** One shopper's visit. Most browse; some buy. */
async function session() {
  const ua = pick(AGENTS);
  const sid = `s_${Math.random().toString(36).slice(2, 12)}`;
  const think = () => sleep(400 + Math.random() * 2600);

  await req('GET', `/api/products${chance(0.6) ? `?category=${pick(CATEGORIES)}` : ''}`, null, ua);
  if (chance(0.3)) { await think(); await req('GET', `/api/search?q=${pick(SEARCHES)}`, null, ua); }

  const views = 1 + Math.floor(Math.random() * 5);
  let carted = 0;
  for (let i = 0; i < views; i++) {
    await think();
    // A stale link now and then: the product no longer exists.
    const id = chance(0.03) ? 9000 + Math.floor(Math.random() * 999) : pick(productIds) || 1;
    const r = await req('GET', `/api/products/${id}`, null, ua);
    if (r.status === 200 && chance(0.28)) {
      await think();
      const c = await req('POST', `/api/cart/${sid}/items`, { productId: id, qty: chance(0.85) ? 1 : 2 }, ua);
      if (c.status === 201) carted++;
    }
  }
  if (!carted) return;
  await think();
  await req('GET', `/api/cart/${sid}`, null, ua);
  if (!chance(0.55)) return; // abandoned cart
  await think();
  const coupon = chance(0.15) ? pick(['TRAIL10', 'WINTER20', 'CREW15', 'FREESTUFF']) : undefined;
  const r = await req('POST', '/api/checkout', {
    sid, email: `${sid}@example.com`, card: pick(CARDS), coupon,
  }, ua);
  if (r.status === 201) {
    stats.orders++;
    if (chance(0.4)) { await sleep(3000 + Math.random() * 8000); await req('GET', `/api/orders/${r.data.ref}`, null, ua); }
  }
}

// ---------------------------------------------------------------- traffic shape
let saleUntil = 0;
function targetRps(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', minute: 'numeric', weekday: 'short', hour12: false })
    .formatToParts(now).reduce((o, p) => ((o[p.type] = p.value), o), {});
  const hour = Number(parts.hour) + Number(parts.minute) / 60;
  // Two humps: lunch (~12:30) and evening (~20:00), floor overnight.
  const bump = (centre, width) => Math.exp(-((hour - centre) ** 2) / (2 * width ** 2));
  let shape = Math.max(0.08, 0.55 * bump(12.5, 2.2) + 1.0 * bump(20, 2.6) + 0.35 * bump(16, 3));
  shape = Math.min(1, shape);
  if (parts.weekday === 'Sat' || parts.weekday === 'Sun') shape *= 0.75;
  let rps = MIN_RPS + (PEAK_RPS - MIN_RPS) * shape;
  if (Date.now() < saleUntil) rps *= 2.5;
  return rps * (0.85 + Math.random() * 0.3);
}

const REQS_PER_SESSION = 5.5;
let active = 0;
async function spawnLoop() {
  for (;;) {
    const sessionsPerSec = targetRps() / REQS_PER_SESSION;
    await sleep(-Math.log(1 - Math.random()) * 1000 / sessionsPerSec); // Poisson arrivals
    if (active > 400) continue; // the site is so slow that shoppers pile up; shed rather than grow forever
    active++;
    session().finally(() => active--);
  }
}

// ---------------------------------------------------------------- auto chaos
const SCENARIOS = [
  { fault: 'catalog.slow_db', value: 0.9, minutes: [6, 14] },
  { fault: 'catalog.cache_off', value: 1, minutes: [10, 25] },
  { fault: 'payments.error_rate', value: 0.35, minutes: [5, 12] },
  { fault: 'payments.latency_ms', value: 2800, minutes: [8, 15] },
  { fault: 'cart.error_rate', value: 0.25, minutes: [4, 9] },
  { fault: 'checkout.leak', value: 1, minutes: [20, 40] },
  { fault: 'fulfilment.stall', value: 1, minutes: [10, 20] },
  { fault: 'storefront.cpu_ms', value: 60, minutes: [6, 12] },
];
async function chaosLoop() {
  await sleep(10 * 60 * 1000);
  for (;;) {
    const s = pick(SCENARIOS);
    const minutes = s.minutes[0] + Math.random() * (s.minutes[1] - s.minutes[0]);
    const r = await fetch(`${BASE}/admin/chaos`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-chaos-token': TOKEN, 'x-chaos-by': 'loadgen-auto' },
      body: JSON.stringify({ fault: s.fault, value: s.value, minutes }),
    }).catch(() => null);
    log('auto chaos', { fault: s.fault, minutes: Math.round(minutes), status: r?.status });
    await sleep((45 + Math.random() * 75) * 60 * 1000);
  }
}

function flashSales() {
  setInterval(() => {
    if (chance(1 / 30)) { saleUntil = Date.now() + (8 + Math.random() * 12) * 60000; log('flash sale started'); }
  }, 6 * 60000);
}

(async () => {
  for (;;) {
    const r = await req('GET', '/api/products', null, AGENTS[0]);
    if (r.status === 200 && r.data?.products?.length) { productIds = r.data.products.map((p) => p.id); break; }
    log('waiting for the shop');
    await sleep(5000);
  }
  log('starting', { products: productIds.length, peakRps: PEAK_RPS, chaosAuto: CHAOS_AUTO });
  setInterval(() => {
    log('stats', { ...stats, activeSessions: active, targetRps: Number(targetRps().toFixed(2)) });
    stats.requests = stats.errors = stats.orders = 0;
  }, 60000);
  flashSales();
  if (CHAOS_AUTO && TOKEN) chaosLoop();
  spawnLoop();
})();
