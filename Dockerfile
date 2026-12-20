# Billnaw Cafe POS — Production Cloud Run Container (API-only Express service)
# Region: asia-southeast1 (co-located with live Firestore DB)
# Scaling: min-instances=0, max-instances=1, concurrency=80, 512Mi RAM, 1 vCPU
FROM node:22-slim

WORKDIR /app

ENV NODE_ENV=production \
    API_ONLY=true \
    DATA_DIR=/tmp/billnaw \
    HOST=0.0.0.0 \
    PORT=8080

# Install strictly production dependencies (ignore lifecycle scripts for supply-chain hardening)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Explicit backend-only runtime allowlist (never COPY . . so frontend/tests/secrets stay out of image)
COPY server.js ./
COPY server/ ./server/
COPY database/server-functions/ ./database/server-functions/
COPY src/core/ ./src/core/

# Ensure ephemeral runtime workspace under /tmp is owned by non-root user
RUN mkdir -p /tmp/billnaw/uploads/food-images /tmp/billnaw/data/reports \
    && chown -R node:node /tmp/billnaw

# Drop privileges — /app remains root-owned and read-only to the Node runtime
USER node

EXPOSE 8080

# Local container healthcheck (Cloud Run uses HTTP startup/liveness probes on /api/health)
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Exec form so Cloud Run SIGTERM reaches Node PID 1 directly for graceful drain
CMD ["node", "server.js"]
