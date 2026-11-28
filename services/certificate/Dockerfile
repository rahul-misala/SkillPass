# Build context: repo root (see docker-compose.yml)
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/workflow/package.json services/workflow/
COPY services/certificate/package.json services/certificate/
COPY services/notification/package.json services/notification/
COPY services/verification/package.json services/verification/
COPY services/mocks/package.json services/mocks/
COPY web/package.json web/
RUN npm ci --workspace @skillpass/shared --workspace @skillpass/certificate --no-audit --no-fund
COPY packages/shared packages/shared
COPY services/certificate services/certificate
RUN npm run build -w @skillpass/shared && npm run build -w @skillpass/certificate

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/shared/package.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/services/certificate/package.json services/certificate/
COPY --from=build /app/services/certificate/dist services/certificate/dist
COPY --from=build /app/services/certificate/drizzle services/certificate/drizzle
# A fresh named volume copies this directory's ownership, so the node user can write PDFs.
RUN mkdir -p /data/pdf && chown node:node /data/pdf
USER node
WORKDIR /app/services/certificate
ENV PORT=4002
EXPOSE 4002
HEALTHCHECK --interval=5s --timeout=3s --start-period=20s --retries=10 \
  CMD wget -qO- http://127.0.0.1:4002/health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
