# Small, production Node image for Cloud Run.
FROM node:20-slim

ENV NODE_ENV=production
WORKDIR /app

# Install deps first (better layer caching). Only production deps.
COPY package*.json ./
RUN npm install --omit=dev

# App source.
COPY . .

# Cloud Run sets PORT (defaults to 8080); our server reads it.
EXPOSE 8080
CMD ["node", "server.js"]
