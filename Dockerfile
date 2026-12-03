# Сайт + CRM + API одним процессом Node.
FROM node:22-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4180
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY index.html events.html ./
COPY src ./src
COPY public ./public
COPY crm ./crm
COPY server ./server
USER node
EXPOSE 4180
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4180/healthz >/dev/null || exit 1
CMD ["node", "server/index.mjs"]
