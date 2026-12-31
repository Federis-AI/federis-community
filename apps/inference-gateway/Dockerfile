FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build

# Node 25+ no longer bundles corepack; keep this in step with "packageManager" in package.json.
RUN npm install --global pnpm@10.13.1

WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/inference-gateway/package.json apps/inference-gateway/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/aws-sigv4/package.json packages/aws-sigv4/package.json

RUN pnpm install --frozen-lockfile

COPY . .

RUN pnpm --filter @federis/inference-gateway build && \
    ESBUILD_BIN="$(find node_modules/.pnpm -path '*/esbuild/bin/esbuild' | sort | tail -n 1)" && \
    "$ESBUILD_BIN" apps/inference-gateway/src/server.ts \
      --bundle \
      --platform=node \
      --format=esm \
      --target=es2022 \
      --outfile=apps/inference-gateway/dist/server.js \
      --external:fastify \
      --external:@fastify/cors \
      --external:redis \
      --external:zod && \
    printf 'export {};\n' > apps/inference-gateway/dist/server.d.ts && \
    pnpm --filter @federis/inference-gateway deploy --legacy --prod /deploy

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

WORKDIR /workspace/apps/inference-gateway

COPY --from=build /deploy/node_modules ./node_modules
COPY --from=build /workspace/apps/inference-gateway/package.json ./package.json
COPY --from=build /workspace/apps/inference-gateway/dist ./dist

RUN rm -rf \
      /opt/yarn* \
      /usr/local/bin/corepack \
      /usr/local/bin/npm \
      /usr/local/bin/npx && \
    chown -R node:node /workspace

EXPOSE 8081

USER node

CMD ["node", "dist/server.js"]
