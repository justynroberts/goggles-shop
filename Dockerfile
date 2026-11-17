# MIT License - Copyright (c) fintonlabs.com
# One image for every service; SERVICE picks which one runs.
# Alpine ships busybox wget, which Coolify's healthcheck needs.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src
USER node
EXPOSE 8080
CMD ["node", "--require", "./src/otel.js", "src/index.js"]
