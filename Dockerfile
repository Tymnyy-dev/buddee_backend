FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN ONNXRUNTIME_NODE_INSTALL=skip npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY src/schema.sql ./src/
COPY src/pricing/*.sql src/pricing/*.mjs ./src/pricing/
COPY src/dashboard/index.html src/dashboard/dashboard.css ./src/dashboard/
RUN mkdir -p /home/node/llm-cache && chown node:node /home/node/llm-cache
USER node
EXPOSE 8080
CMD ["sh", "-c", "node dist/migrate.js && exec node dist/server.js"]
