FROM node:22.23.5-alpine3.24 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Only built with `docker build --target test` (scripts/test-all.sh); the final image never has it.
FROM build AS test
COPY tsconfig.test.json vitest.config.ts ./
COPY test ./test
# imputeRatings reads the prompt from prompts/.
COPY prompts ./prompts
RUN npm test

FROM node:22.23.5-alpine3.24 AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22.23.5-alpine3.24
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY prompts ./prompts
USER node
CMD ["node", "dist/index.js"]
