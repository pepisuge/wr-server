FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
# Optional runtime (WR_RUNTIME=bun in docker/.env): same code, about half the CPU per relayed UDP frame in our bench.
COPY --from=oven/bun:1.4-alpine /usr/local/bin/bun /usr/local/bin/bun
COPY . .
USER node
CMD ["node", "auth-server.js"]
