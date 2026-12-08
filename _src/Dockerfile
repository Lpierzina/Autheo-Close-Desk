FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY next.config.ts postcss.config.mjs tsconfig.json security-headers.json ./
COPY src/ src/
COPY scripts/static-csp.mjs scripts/
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=build /app/out/ out/
COPY security-headers.json ./
COPY server/ server/
COPY scripts/serve.mjs scripts/db.mjs scripts/shadw-start.sh scripts/
USER node
EXPOSE 3000
CMD ["sh", "scripts/shadw-start.sh"]
