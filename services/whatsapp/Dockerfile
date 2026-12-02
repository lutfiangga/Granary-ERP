# WhatsApp Web bridge (whatsapp-web.js + Debian Chromium, which also ships arm64).
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium tini fonts-liberation \
    && rm -rf /var/lib/apt/lists/*
ENV PUPPETEER_SKIP_DOWNLOAD=1 CHROMIUM_PATH=/usr/bin/chromium NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY *.js ./
EXPOSE 3001
ENTRYPOINT ["tini", "--"]
CMD ["node", "index.js"]
