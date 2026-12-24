# BrowserNet with accounts, for a server on the internet. README.md, "Put it on the internet", says how to use it.
FROM node:24-trixie-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN npm ci --no-audit --no-fund \
  && npm run build -w @browsernet/console \
  && npm prune --omit=dev --no-audit --no-fund \
  && rm -rf apps/console/.next/cache

FROM node:24-trixie-slim
# For backups. The version has to be at least the one of the database.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates postgresql-client-17 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build /app /app
# `browsernet invite` and `browsernet backup`, from anywhere on the server.
RUN printf '#!/bin/sh\nset -e\ncd /app\nname="$1"\nshift\nexec npm run --silent "$name" -- "$@"\n' > /usr/local/bin/browsernet \
  && chmod 755 /usr/local/bin/browsernet \
  # The newest file of all, so that nothing is built again at the start.
  && touch apps/console/.next/BUILD_ID
USER node
EXPOSE 8080
# Without --play-money, people pay at the stores for real. That needs a database of its own.
CMD ["node", "--import", "tsx", "apps/api/src/main.ts", "--accounts", "--play-money", "--no-open"]
