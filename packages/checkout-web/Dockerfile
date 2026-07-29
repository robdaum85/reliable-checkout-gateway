FROM node:20-alpine AS build
WORKDIR /workspace/packages/checkout-web
COPY packages/checkout-web/package*.json ./
RUN npm ci
COPY packages/checkout-web ./
RUN mkdir -p ../api/public && npm run build
