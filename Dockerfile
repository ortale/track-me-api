FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS build
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm ci --no-audit --no-fund
COPY prisma.config.ts tsconfig.json ./
COPY prisma ./prisma
COPY src ./src
RUN npm run prisma:generate && npm run build
COPY deploy/runtime.cjs ./

FROM build AS migrate
USER node
ENTRYPOINT ["node","runtime.cjs","migrate"]

FROM build AS checks
COPY test ./test
USER node
CMD ["node","--import","tsx","--test","test/production.test.ts"]

FROM base AS dependencies
# Do not retain the CLI and compiler via @prisma/client's optional peers.
# Only this intermediate package manifest changes. Keep the lockfile intact.
RUN npm pkg delete devDependencies \
 && npm ci --omit=dev --omit=peer --no-audit --no-fund \
 && test ! -e node_modules/prisma && test ! -e node_modules/typescript \
 && node -e "require('argon2'); require('@prisma/client/runtime/client'); require('@prisma/adapter-mariadb')"

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY deploy/runtime.cjs ./
USER node
ENTRYPOINT ["node","runtime.cjs"]
CMD ["serve"]
