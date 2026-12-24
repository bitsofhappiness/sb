FROM node:22-slim AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci || npm install
COPY . .
RUN npm run build:platform && npm run build:site

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /app/package.json /app/package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src/mode.json ./src/mode.json
COPY --from=builder /app/src/public ./src/public
COPY --from=builder /app/packages/platform/admin-ui/dist ./packages/platform/admin-ui/dist
EXPOSE 8080
CMD ["node", "dist/platform/server/index.js"]
