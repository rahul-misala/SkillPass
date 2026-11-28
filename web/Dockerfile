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
RUN npm ci --workspace web --no-audit --no-fund
COPY web web
RUN npm run build -w web

FROM nginx:alpine
COPY web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 80
