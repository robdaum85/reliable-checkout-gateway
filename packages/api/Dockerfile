FROM node:20-alpine AS checkout-build
WORKDIR /workspace/packages/checkout-web
COPY packages/checkout-web/package*.json ./
RUN npm ci
COPY packages/checkout-web ./
RUN mkdir -p ../api/public && npm run build

FROM node:20-alpine AS api-build
WORKDIR /app
COPY packages/api/package*.json ./
RUN npm ci
COPY packages/api ./
RUN npm run build

FROM node:20-alpine
WORKDIR /app
COPY packages/api/package*.json ./
RUN npm ci --omit=dev
COPY --from=api-build /app/dist ./dist
COPY packages/api/src ./src
COPY --from=checkout-build /workspace/packages/api/public ./public
CMD ["node", "dist/server.js"]
