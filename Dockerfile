FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json server.ts orders.ts migrate.ts ./
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json schema.sql ./
COPY dashboard ./dashboard
USER node
EXPOSE 8080
CMD ["sh", "-c", "node dist/migrate.js && exec node dist/server.js"]
