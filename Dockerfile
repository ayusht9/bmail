# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html splash.html vite.config.js ./
COPY src ./src
COPY src-tauri/icons ./src-tauri/icons
COPY scripts ./scripts
COPY engine ./engine

RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    BMAIL_DATA_DIR=/data \
    MAIL_VAULT_DATA_DIR=/data \
    BMAIL_MODEL_DIR=/app/models/potion-base-8M

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY engine ./engine
COPY server ./server

# Bake the pinned, hash-verified local search model into the image so email
# search works offline. Mail content is never sent anywhere.
RUN node engine/rag-embed.cjs --download /app/models/potion-base-8M

RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "server/index.cjs"]
