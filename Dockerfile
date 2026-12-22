# Pathfy: REST API + explorer. Node 22 ships node:sqlite, so there is no native build step.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production NODE_NO_WARNINGS=1 NPM_CONFIG_UPDATE_NOTIFIER=false PORT=3000 PATHFY_DB=/app/state/pathfy.sqlite
COPY package.json package-lock.json ./
# tsx stays installed so the testnet demo scripts can run in the same image.
RUN npm ci --include=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY test ./test
COPY data ./data
COPY public ./public
RUN mkdir -p /app/state /app/.pathfy && chown -R node:node /app/state /app/.pathfy
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/api/main.js"]
