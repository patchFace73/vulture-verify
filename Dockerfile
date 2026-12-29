FROM node:26.10.0-bookworm-slim AS build
RUN npm install --global pnpm@10.30.3
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY worker/package.json worker/package.json
COPY frontend/package.json frontend/package.json
COPY runtime/package.json runtime/package.json
COPY bridge/package.json bridge/package.json
RUN pnpm install --frozen-lockfile
COPY worker/src worker/src
COPY frontend frontend
COPY runtime runtime
RUN pnpm --dir frontend build && pnpm --dir runtime build

FROM node:26.10.0-bookworm-slim AS production
RUN apt-get update && apt-get install --yes --no-install-recommends util-linux ca-certificates && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 verify && useradd --uid 10001 --gid 10001 --no-create-home verify \
    && mkdir -p /data /backup && chown verify:verify /data /backup
WORKDIR /app
COPY --from=build /app/runtime/dist ./runtime/dist
COPY --from=build /app/frontend/dist ./frontend/dist
COPY db/migrations ./db/migrations
ENV DATA_DIR=/data MIGRATIONS_DIR=/app/db/migrations ASSETS_DIR=/app/frontend/dist PORT=3000
USER 10001:10001
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "runtime/dist/server.mjs"]
