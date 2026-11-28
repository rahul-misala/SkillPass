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
RUN npm ci --workspace @skillpass/shared --workspace @skillpass/workflow --no-audit --no-fund
COPY packages/shared packages/shared
COPY services/workflow services/workflow
RUN npm run build -w @skillpass/shared && npm run build -w @skillpass/workflow

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/shared/package.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/services/workflow/package.json services/workflow/
COPY --from=build /app/services/workflow/dist services/workflow/dist
COPY --from=build /app/services/workflow/drizzle services/workflow/drizzle
USER node
WORKDIR /app/services/workflow
ENV PORT=4001
EXPOSE 4001
HEALTHCHECK --interval=5s --timeout=3s --start-period=20s --retries=10 \
  CMD wget -qO- http://127.0.0.1:4001/health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
