# syntax=docker/dockerfile:1
# ---- build ----
FROM node:22-alpine AS build
WORKDIR /app
# Dev dependencies are needed to compile TypeScript, but not the test-only MongoDB binary download.
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
COPY tenants.json ./
RUN npm run build && npm prune --omit=dev

# ---- runtime ----
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --from=build --chown=node:node /app/tenants.json ./tenants.json
COPY --from=build --chown=node:node /app/tenants.json ./dist/tenants.json
USER node
EXPOSE 4000
# Uses $PORT when the platform injects one (Cloud Run), otherwise 4000.
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- "http://127.0.0.1:${PORT:-4000}/health/live" || exit 1
CMD ["node", "dist/server.js"]
