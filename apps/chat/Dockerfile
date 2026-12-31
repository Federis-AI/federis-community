FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build

# Node 25+ no longer bundles corepack; keep this in step with "packageManager" in package.json.
RUN npm install --global pnpm@10.13.1

WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/chat/package.json apps/chat/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/realtime-client/package.json packages/realtime-client/package.json

RUN pnpm install --frozen-lockfile

COPY apps/chat apps/chat
COPY packages/contracts packages/contracts
COPY packages/realtime-client packages/realtime-client

RUN pnpm --filter @federis/chat build

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

WORKDIR /workspace/apps/chat

COPY --from=build /workspace/apps/chat/dist ./dist
COPY --from=build /workspace/apps/chat/entrypoint.sh ./entrypoint.sh
COPY --from=build /workspace/apps/chat/serve-static.mjs ./serve-static.mjs

RUN chmod +x ./entrypoint.sh && chown -R node:node /workspace/apps/chat

USER node

ENV PORT=5175

EXPOSE 5175

CMD ["sh", "./entrypoint.sh"]
