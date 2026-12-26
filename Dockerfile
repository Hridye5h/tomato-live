FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
USER node
# Migrations are safe to run on every start: several instances take turns, and finished ones are skipped.
# exec hands SIGTERM to Node, so a new release lets requests finish.
CMD ["sh", "-c", "node dist/migrate.js --seed && exec node dist/main.js"]
