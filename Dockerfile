FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS dependencies
WORKDIR /build
COPY package.json package-lock.json ./
COPY scripts/business-inventory.js ./
RUN node business-inventory.js prepare \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && node business-inventory.js

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
WORKDIR /app
COPY --from=dependencies /build/node_modules/ ./node_modules/
COPY --from=dependencies /build/business-dependencies.json ./
COPY src/ ./src/
COPY scripts/business-init.js scripts/business-admin.js ./scripts/
COPY mcp-server.js ./
# Private source checkouts can use umask 077. Runtime code must remain readable by the node user.
RUN chmod -R a+rX src scripts mcp-server.js
ENV NODE_ENV=production API_EDITION=business
USER node
CMD ["node", "src/server.js"]
