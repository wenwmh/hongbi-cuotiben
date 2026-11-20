FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install -g pnpm@12.17.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/tsconfig.json packages/schema/
COPY apps/web/package.json apps/web/tsconfig.json apps/web/vite.config.ts apps/web/index.html apps/web/
RUN pnpm install --frozen-lockfile --filter @hongbi/web... --filter .
COPY packages/schema/src/ packages/schema/src/
COPY apps/web/src/ apps/web/src/
RUN pnpm exec tsc -b packages/schema && pnpm --filter @hongbi/web build

FROM nginx:1.27-alpine AS runtime
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
