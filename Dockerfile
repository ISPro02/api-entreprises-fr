FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src/ ./src/
COPY scripts/business-*.js ./scripts/
COPY mcp-server.js ./
ENV NODE_ENV=production API_EDITION=business
USER node
CMD ["node", "src/server.js"]
