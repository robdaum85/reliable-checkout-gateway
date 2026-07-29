FROM node:20-alpine
WORKDIR /app/packages/mock-acquirer
COPY packages/mock-acquirer/package*.json ./
RUN npm ci
COPY packages/mock-acquirer/src ./src
CMD ["npm", "start"]
