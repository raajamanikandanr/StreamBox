FROM node:22-alpine AS base
WORKDIR /app

# Install dependencies and build frontend bundle
COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
ENV PORT=5000
EXPOSE 5000

CMD ["sh", "-c", "npm run db:migrate && npm run server"]
