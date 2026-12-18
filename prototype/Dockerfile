# FlyttMail prototype: staging image.
# Build context is the repository root (DEPLOYPRO dockerfile_path: prototype/Dockerfile).
# Staging only: DELIVERY_PROVIDERS=log is expected; this image does not run an MTA.
FROM node:22-slim

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATABASE_PATH=/data/flyttmail.db \
    OUTBOX_DIR=/data/outbox

WORKDIR /app

# Install only the prototype workspace's runtime dependencies from the root lockfile.
COPY package.json package-lock.json ./
COPY prototype/package.json prototype/package.json
RUN npm ci --workspace=prototype --include-workspace-root=false --omit=dev --ignore-scripts \
 && npm cache clean --force

COPY prototype/src prototype/src
COPY prototype/public prototype/public

RUN mkdir -p /data && chown -R node:node /data
USER node

WORKDIR /app/prototype
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "src/index.ts"]
