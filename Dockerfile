# One container: the Node app plus a local Redis for hot state (rider locations, queue, pub/sub).
# Durable data lives in Postgres (DATABASE_URL). If REDIS_URL is set, the bundled Redis is not started.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends redis-server && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY docker-start.sh ./
RUN chmod +x docker-start.sh
EXPOSE 3000
CMD ["./docker-start.sh"]
