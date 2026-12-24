# syntax=docker/dockerfile:1
# Single web image: built dashboard, Express API, and the queue workers.
FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

COPY package.json ./
COPY frontend/package.json frontend/package-lock.json frontend/
COPY backend/package.json backend/package-lock.json backend/
RUN npm --prefix frontend ci --include=dev && npm --prefix backend ci --include=dev

COPY frontend/ frontend/
COPY backend/ backend/
COPY landing/ landing/
RUN npm --prefix backend run db:generate && npm --prefix frontend run build

ENV NODE_ENV=production
WORKDIR /app/backend
USER node
EXPOSE 4000
CMD ["sh", "-c", "npm run db:migrate:deploy && exec node src/server.js"]
