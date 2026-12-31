FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build

# Node 25+ no longer bundles corepack; keep this in step with "packageManager" in package.json.
RUN npm install --global pnpm@10.13.1

WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/aws-sigv4/package.json packages/aws-sigv4/package.json
COPY packages/provider-sdk/package.json packages/provider-sdk/package.json
COPY packages/test-data/package.json packages/test-data/package.json

RUN pnpm install --frozen-lockfile

COPY . .

RUN pnpm --filter @federis/api build

RUN pnpm --filter @federis/api deploy --legacy --prod /prod/api && \
    rm -rf \
      /prod/api/.env \
      /prod/api/coverage \
      /prod/api/Dockerfile \
      /prod/api/src \
      /prod/api/test \
      /prod/api/tsconfig.json

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

WORKDIR /workspace/apps/api

COPY --from=build /prod/api ./
COPY --from=build /workspace/apps/api/migrations ./migrations

RUN rm -rf \
      /opt/yarn* \
      /usr/local/bin/corepack \
      /usr/local/bin/npm \
      /usr/local/bin/npx \
      /usr/local/bin/yarn \
      /usr/local/bin/yarnpkg \
      /usr/local/lib/node_modules/corepack \
      /usr/local/lib/node_modules/npm && \
    chown -R node:node /workspace/apps/api

USER node

EXPOSE 4000

CMD ["node", "dist/server.js"]
