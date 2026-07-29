FROM node:20-alpine
WORKDIR /app/packages/merchant-demo
COPY packages/merchant-demo/package*.json ./
RUN npm ci
COPY packages/merchant-demo/src ./src
COPY packages/sdk /app/packages/sdk
CMD ["npm", "start"]
