FROM node:24-bookworm-slim AS toolchain
WORKDIR /app
RUN npm install -g pnpm@12.17.0
ENV SHARP_IGNORE_GLOBAL_LIBVIPS=1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/schema/package.json packages/schema/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/grading-core/package.json packages/grading-core/package.json
COPY packages/grading-mcp/package.json packages/grading-mcp/package.json
COPY packages/pi-grader/package.json packages/pi-grader/package.json
COPY evals/package.json evals/package.json

FROM toolchain AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.base.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY evals/ evals/
RUN pnpm build:backend

FROM toolchain AS production-deps
RUN pnpm --filter '@hongbi/api...' --filter '@hongbi/worker...' install --frozen-lockfile --prod

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=production-deps /app/apps/api ./apps/api
COPY --from=production-deps /app/apps/worker ./apps/worker
COPY --from=production-deps /app/packages ./packages
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/apps/worker/dist ./apps/worker/dist
COPY --from=build /app/packages/schema/dist ./packages/schema/dist
COPY --from=build /app/packages/db/dist ./packages/db/dist
COPY --from=build /app/packages/db/migrations ./packages/db/migrations
COPY --from=build /app/packages/grading-core/dist ./packages/grading-core/dist
COPY --from=build /app/packages/grading-mcp/dist ./packages/grading-mcp/dist
COPY --from=build /app/packages/pi-grader/dist ./packages/pi-grader/dist
RUN mkdir -p /app/data && chown node:node /app/data
USER node
CMD ["node","apps/api/dist/main.js"]
