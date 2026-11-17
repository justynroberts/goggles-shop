// MIT License - Copyright (c) fintonlabs.com
// One image, many services: SERVICE picks which one this container runs.
'use strict';

const SERVICES = ['storefront', 'catalog', 'cart', 'checkout', 'payments', 'fulfilment', 'loadgen'];
const name = process.env.SERVICE;
if (!SERVICES.includes(name)) {
  console.error(`SERVICE must be one of ${SERVICES.join(', ')}`);
  process.exit(2);
}
require(`./services/${name}`);
