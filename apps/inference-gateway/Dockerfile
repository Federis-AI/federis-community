FROM node:22-alpine

RUN corepack enable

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
    printf 'export {};\n' > apps/inference-gateway/dist/server.d.ts

EXPOSE 8081

USER node

CMD ["node", "apps/inference-gateway/dist/server.js"]
