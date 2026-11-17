// MIT License - Copyright (c) fintonlabs.com
// payments: fronts an external card gateway. The gateway is simulated, but it
// is recorded as a real CLIENT span to an external host, so it shows up as a
// third-party dependency with its own latency and error rate.
'use strict';

const { makeApp, listen, h, tracer, api, fault, startChaosPolling, HttpError, sleep, lognormal, meter, log } = require('../lib');

const GATEWAY = 'api.cardgateway.example';
const charges = meter.createCounter('payments.charges', { description: 'Card charges by outcome' });

async function gatewayCharge(amountCents, card) {
  return tracer.startActiveSpan(`POST ${GATEWAY}/v1/charges`, {
    kind: api.SpanKind.CLIENT,
    attributes: {
      'http.request.method': 'POST', 'server.address': GATEWAY, 'server.port': 443,
      'url.full': `https://${GATEWAY}/v1/charges`, 'peer.service': 'card-gateway',
      'payment.amount_cents': amountCents, 'payment.card_brand': card.brand,
    },
  }, async (span) => {
    try {
      await sleep(lognormal(160, 0.45) + fault('payments.latency_ms') * (0.6 + Math.random() * 0.8));
      const errRate = fault('payments.error_rate');
      if (errRate > 0 && Math.random() < errRate) {
        span.setAttribute('http.response.status_code', 502);
        throw new HttpError(502, 'card gateway: upstream connect error or disconnect/reset before headers', 'gateway_error');
      }
      // Declines are business outcomes, not faults: 402, span stays OK.
      const declined = card.number?.endsWith('0002') || Math.random() < 0.025;
      span.setAttribute('http.response.status_code', declined ? 402 : 200);
      span.setAttribute('payment.outcome', declined ? 'declined' : 'approved');
      return { declined, id: `ch_${Math.random().toString(36).slice(2, 14)}` };
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: api.SpanStatusCode.ERROR, message: err.message });
      throw err;
    } finally {
      span.end();
    }
  });
}

const app = makeApp();

app.post('/charge', h(async (req, res) => {
  const { amountCents, card = {}, orderRef } = req.body || {};
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new HttpError(400, 'amountCents must be a positive integer');
  try {
    const r = await gatewayCharge(amountCents, card);
    charges.add(1, { outcome: r.declined ? 'declined' : 'approved', 'card.brand': card.brand || 'unknown' });
    if (r.declined) {
      log.info({ orderRef, amountCents }, 'card declined');
      throw new HttpError(402, 'card declined', 'card_declined');
    }
    log.info({ orderRef, amountCents, charge: r.id }, 'charge approved');
    res.json({ chargeId: r.id });
  } catch (err) {
    if (err.status === 502) charges.add(1, { outcome: 'error', 'card.brand': card.brand || 'unknown' });
    throw err;
  }
}));

startChaosPolling();
listen(app);
