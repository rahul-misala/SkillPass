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
RUN npm ci --workspace @skillpass/shared --workspace @skillpass/verification --no-audit --no-fund
COPY packages/shared packages/shared
COPY services/verification services/verification
RUN npm run build -w @skillpass/shared && npm run build -w @skillpass/verification

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/shared/package.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/services/verification/package.json services/verification/
COPY --from=build /app/services/verification/dist services/verification/dist
COPY --from=build /app/services/verification/drizzle services/verification/drizzle
USER node
WORKDIR /app/services/verification
ENV PORT=4004
EXPOSE 4004
HEALTHCHECK --interval=5s --timeout=3s --start-period=20s --retries=10 \
  CMD wget -qO- http://127.0.0.1:4004/health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
