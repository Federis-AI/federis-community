# Federis multimodal gateway (apps/multimodal-gateway): bundled into one
# file, so the runtime image carries only Node and server.mjs.
#   docker build -f apps/multimodal-gateway/Dockerfile -t <registry>/federis-ai/multimodal-gateway:<tag> .
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build

# Node 25+ no longer bundles corepack; keep this in step with "packageManager" in package.json.
RUN npm install --global pnpm@10.13.1

WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/multimodal-gateway/package.json apps/multimodal-gateway/package.json

RUN pnpm install --frozen-lockfile --ignore-scripts --filter @federis/multimodal-gateway

COPY apps/multimodal-gateway apps/multimodal-gateway

RUN ESBUILD_BIN="$(find node_modules/.pnpm -path '*/esbuild/bin/esbuild' | sort | tail -n 1)" && \
    "$ESBUILD_BIN" apps/multimodal-gateway/src/server.ts \
      --bundle \
      --platform=node \
      --format=esm \
      --target=node22 \
      --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
      --outfile=/out/server.mjs

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

WORKDIR /app

COPY --from=build /out/server.mjs ./server.mjs

ENV NODE_ENV=production PORT=8090

EXPOSE 8090

USER node

CMD ["node", "server.mjs"]
