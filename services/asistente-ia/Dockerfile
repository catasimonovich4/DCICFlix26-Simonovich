# packages/catalog-search comes in as the additional build context "catalog-search"
# (docker-compose.yml, scripts/test-all.sh). The repo layout is kept under /repo so the
# "file:../../packages/catalog-search" dependency resolves the same as in a clone.
FROM node:22.23.5-alpine3.24 AS build
WORKDIR /repo/services/asistente-ia
COPY --from=catalog-search package.json tsconfig.json /repo/packages/catalog-search/
COPY --from=catalog-search src /repo/packages/catalog-search/src
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Only built with `docker build --target test` (scripts/test-all.sh); the final image never has it.
FROM build AS test
COPY tsconfig.test.json vitest.config.ts ./
COPY prompts ./prompts
COPY test ./test
RUN npm test

FROM node:22.23.5-alpine3.24 AS prod-deps
WORKDIR /repo/services/asistente-ia
COPY --from=catalog-search package.json /repo/packages/catalog-search/
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22.23.5-alpine3.24
ENV NODE_ENV=production
WORKDIR /repo/services/asistente-ia
# node_modules/catalog-search is a symlink to this folder.
COPY --from=build /repo/packages/catalog-search/package.json /repo/packages/catalog-search/
COPY --from=build /repo/packages/catalog-search/dist /repo/packages/catalog-search/dist
COPY --from=prod-deps /repo/services/asistente-ia/node_modules ./node_modules
COPY --from=build /repo/services/asistente-ia/dist ./dist
COPY package.json ./
COPY prompts ./prompts
USER node
CMD ["node", "dist/index.js"]
