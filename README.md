# Ridgeline Outfitters (goggles-shop)

A small online shop that exists to produce realistic telemetry for
[Goggles](https://goggles.apps.fintonlabs.com). It runs six real Node services
on top of real Postgres and Redis, all instrumented with the OpenTelemetry SDK,
plus a load generator that shops on a UK-shaped daily curve and injects faults
on a schedule.

```
loadgen -> storefront -> catalog  -> Postgres, Redis cache
                      -> cart     -> Redis, catalog
                      -> checkout -> cart, catalog (reserve), payments -> card gateway (external)
                                  -> Postgres (orders) -> Redis stream "orders"
                                                            -> fulfilment -> Postgres, mailer (external)
```

## What Goggles sees

- **Traces** across all six services. The stream hop from checkout to
  fulfilment carries `traceparent`, so a trace runs from the shop's front door
  to the shipping email.
- **Database and cache spans** from pg and ioredis, and **external dependencies**:
  `api.cardgateway.example` and `api.mailer.example` appear as CLIENT spans.
- **Logs** from pino, correlated by trace id.
- **Metrics**: runtime and HTTP metrics, plus `shop.orders`, `shop.revenue`,
  `shop.order.value`, `payments.charges`, `catalog.cache.reads`, `cart.items`
  and `fulfilment.queue.backlog`.
- **Normal noise**: about 2.5% of cards are declined (402, not an error), about
  3% of product links are stale (404), some coupons are invalid (400), and
  about 45% of carts are abandoned.

Everything lands in the Goggles workspace `shop`, with `service.namespace=ridgeline`.

## Traffic

Traffic is quiet overnight, picks up at lunch, and peaks around 20:00 London
time, at `LOADGEN_PEAK_RPS` requests per second (default 8). Weekends run at
75%. About once every three hours there's a flash sale, which multiplies
traffic by 2.5 for 8 to 20 minutes.

## Chaos

Faults are Redis keys with a TTL, so every incident heals itself. With
`CHAOS_AUTO=1` the load generator injects one at random every 45 to 120
minutes. To inject one by hand:

```bash
curl https://shop.apps.fintonlabs.com/admin/chaos          # list faults and what's active
curl -XPOST https://shop.apps.fintonlabs.com/admin/chaos \
  -H "x-chaos-token: $CHAOS_TOKEN" -H 'content-type: application/json' \
  -d '{"fault":"payments.error_rate","value":0.4,"minutes":10}'
curl -XDELETE https://shop.apps.fintonlabs.com/admin/chaos -H "x-chaos-token: $CHAOS_TOKEN"
```

| Fault | Effect |
|---|---|
| `catalog.slow_db` | product queries wait N seconds (`pg_sleep`), and the latency spreads upstream |
| `catalog.cache_off` | every read hits Postgres; cache hit rate falls to zero and database load climbs |
| `cart.error_rate` | that fraction of cart calls time out after 1.5 to 3 s with 503 |
| `payments.error_rate` | the card gateway returns 502; checkouts fail |
| `payments.latency_ms` | the gateway slows down; checkout p99 climbs |
| `checkout.leak` | about 2 MB is leaked per checkout until the container is OOM-killed and restarts |
| `fulfilment.stall` | the worker stops consuming, so `fulfilment.queue.backlog` grows; it drains once the fault clears |
| `storefront.cpu_ms` | every request busy-loops for N ms; CPU saturates and the event loop lags |

## Run

```bash
cp .env.example .env    # fill in the values
docker compose up -d --build
```

On Coolify it runs as a Docker Compose application. Only `storefront` gets a
domain, on port 8080.
