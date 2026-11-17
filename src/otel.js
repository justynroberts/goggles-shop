// MIT License - Copyright (c) fintonlabs.com
//
// Loaded with `node --require ./src/otel.js` before anything else, so the
// auto-instrumentations patch express, http, undici (fetch), pg, ioredis and
// pino as they are required. Endpoint, headers, service name and resource
// attributes all come from the standard OTEL_* environment variables.
'use strict';

if (process.env.OTEL_SDK_DISABLED === 'true') return;

const { NodeSDK } = require('@opentelemetry/sdk-node');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-proto');
const { OTLPMetricExporter } = require('@opentelemetry/exporter-metrics-otlp-proto');
const { OTLPLogExporter } = require('@opentelemetry/exporter-logs-otlp-proto');
const { PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics');
const { BatchLogRecordProcessor } = require('@opentelemetry/sdk-logs');

const sdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter(),
  metricReader: new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter(),
    exportIntervalMillis: 15000,
  }),
  logRecordProcessors: [new BatchLogRecordProcessor(new OTLPLogExporter())],
  instrumentations: [
    getNodeAutoInstrumentations({
      // Noise without insight for a demo estate.
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-dns': { enabled: false },
      '@opentelemetry/instrumentation-net': { enabled: false },
      // One span per route, not one per middleware (json parser, query, ...).
      '@opentelemetry/instrumentation-express': { ignoreLayersType: ['middleware', 'router'] },
      '@opentelemetry/instrumentation-http': {
        ignoreIncomingRequestHook: (req) => req.url === '/health',
      },
    }),
  ],
});

sdk.start();
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, () => {
    sdk.shutdown().finally(() => process.exit(0));
  });
}
