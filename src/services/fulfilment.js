// MIT License - Copyright (c) fintonlabs.com
// fulfilment: consumes the "orders" stream, picks, ships and emails. A worker,
// not an HTTP service: its traces continue the checkout's trace through the
// traceparent carried in each message.
'use strict';

const { makeApp, listen, getPool, getRedis, quietly, tracer, api, fault, startChaosPolling, sleep, lognormal, log, meter } = require('../lib');

const STREAM = 'orders';
const GROUP = 'fulfilment';
const CONSUMER = `worker-${process.pid}`;
const shipped = meter.createCounter('fulfilment.shipped', { description: 'Orders shipped' });

let backlog = 0;
meter.createObservableGauge('fulfilment.queue.backlog', { description: 'Orders waiting in the queue', unit: '{order}' })
  .addCallback((r) => r.observe(backlog));

async function step(name, attrs, fn) {
  return tracer.startActiveSpan(name, { attributes: attrs }, async (span) => {
    try { return await fn(span); } catch (err) {
      span.recordException(err);
      span.setStatus({ code: api.SpanStatusCode.ERROR, message: err.message });
      throw err;
    } finally { span.end(); }
  });
}

async function handle(id, fields) {
  const f = {};
  for (let i = 0; i < fields.length; i += 2) f[fields[i]] = fields[i + 1];
  const parent = api.propagation.extract(api.ROOT_CONTEXT, { traceparent: f.traceparent });
  await api.context.with(parent, () => tracer.startActiveSpan(`${STREAM} process`, {
    kind: api.SpanKind.CONSUMER,
    attributes: { 'messaging.system': 'redis', 'messaging.destination.name': STREAM, 'messaging.operation.type': 'process', 'messaging.message.id': id, 'order.ref': f.ref },
  }, async (span) => {
    try {
      await step('pick and pack', { 'order.ref': f.ref }, () => sleep(lognormal(120, 0.6)));
      await getPool().query("UPDATE orders SET status = 'shipped', shipped_at = now() WHERE id = $1", [Number(f.id)]);
      await step('POST api.mailer.example/v3/send', {
        'http.request.method': 'POST', 'server.address': 'api.mailer.example', 'peer.service': 'mailer',
      }, async (s) => {
        await sleep(lognormal(90, 0.5));
        if (Math.random() < 0.01) { s.setAttribute('http.response.status_code', 429); throw new Error('mailer: 429 rate limited, will retry'); }
        s.setAttribute('http.response.status_code', 202);
      }).catch((err) => log.warn({ ref: f.ref, err: err.message }, 'confirmation email deferred'));
      await getRedis().xack(STREAM, GROUP, id);
      shipped.add(1);
      log.info({ ref: f.ref }, 'order shipped');
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: api.SpanStatusCode.ERROR, message: err.message });
      log.error({ ref: f.ref, err: err.message }, 'fulfilment failed');
    } finally { span.end(); }
  }));
}

async function loop() {
  const r = getRedis().duplicate();
  await quietly(() => r.xgroup('CREATE', STREAM, GROUP, '0', 'MKSTREAM').catch(() => {}));
  for (;;) {
    try {
      if (fault('fulfilment.stall')) { await sleep(2000); continue; }
      const res = await quietly(() => r.xreadgroup('GROUP', GROUP, CONSUMER, 'COUNT', 5, 'BLOCK', 2000, 'STREAMS', STREAM, '>'));
      if (!res) continue;
      for (const [, entries] of res) for (const [id, fields] of entries) await handle(id, fields);
    } catch (err) {
      log.warn({ err: err.message }, 'queue read failed');
      await sleep(2000);
    }
  }
}

setInterval(() => {
  quietly(() => getRedis().xpending(STREAM, GROUP)).then((p) => quietly(() => getRedis().xinfo('GROUPS', STREAM)).then((groups) => {
    const g = groups.find((x) => x[1] === GROUP);
    const lag = g ? Number(g[g.indexOf('lag') + 1] || 0) : 0;
    backlog = lag + Number(p[0] || 0);
    if (backlog > 20) log.warn({ backlog }, 'order queue backing up');
  })).catch(() => {});
  // Keep the stream bounded.
  quietly(() => getRedis().xtrim(STREAM, 'MAXLEN', '~', 5000)).catch(() => {});
}, 10000).unref();

startChaosPolling();
loop();
listen(makeApp()); // health only
