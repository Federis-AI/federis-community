FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build

# Node 25+ no longer bundles corepack; keep this in step with "packageManager" in package.json.
RUN npm install --global pnpm@10.13.1

WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/admin/package.json apps/admin/package.json
COPY apps/chat/package.json apps/chat/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/realtime-client/package.json packages/realtime-client/package.json
COPY packages/test-data/package.json packages/test-data/package.json

RUN NODE_ENV=development pnpm install --frozen-lockfile

COPY . .

RUN NODE_ENV=production pnpm --filter @federis/admin build

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

WORKDIR /workspace/apps/admin

COPY --from=build /workspace/apps/admin/dist ./dist
COPY --from=build /workspace/apps/admin/entrypoint.sh ./entrypoint.sh
COPY --from=build /workspace/apps/admin/serve-static.mjs ./serve-static.mjs

RUN rm -rf \
      /opt/yarn* \
      /usr/local/bin/corepack \
      /usr/local/bin/npm \
      /usr/local/bin/npx \
      /usr/local/bin/yarn \
      /usr/local/bin/yarnpkg \
      /usr/local/lib/node_modules/corepack \
      /usr/local/lib/node_modules/npm && \
    chmod +x ./entrypoint.sh && \
    chown -R node:node /workspace/apps/admin

USER node

ENV FEDERIS_WEB_APP_DIR=/workspace/apps/admin
ENV FEDERIS_WEB_SERVER_PATH=/workspace/apps/admin/serve-static.mjs

EXPOSE 5173

CMD ["sh", "/workspace/apps/admin/entrypoint.sh"]
