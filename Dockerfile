FROM node:24-alpine AS dependencies
WORKDIR /workspace/api
COPY api/package.json api/package-lock.json ./
COPY packages/layout-rules /workspace/packages/layout-rules
RUN npm ci

FROM dependencies AS build
WORKDIR /workspace/api
COPY api/nest-cli.json api/tsconfig*.json ./
COPY api/src ./src
COPY packages/layout-rules /workspace/packages/layout-rules
COPY api/db ./db
COPY api/scripts ./scripts
RUN npm run build

FROM node:24-alpine AS production-dependencies
WORKDIR /workspace/api
COPY api/package.json api/package-lock.json ./
COPY packages/layout-rules /workspace/packages/layout-rules
RUN npm ci --omit=dev

FROM node:24-alpine AS runtime
WORKDIR /workspace/api
ENV NODE_ENV=production PORT=3001
COPY --from=production-dependencies /workspace/api/node_modules ./node_modules
COPY --from=build /workspace/api/dist ./dist
COPY --from=build /workspace/packages/layout-rules /workspace/packages/layout-rules
COPY --from=build /workspace/api/db ./db
COPY --from=build /workspace/api/scripts ./scripts
COPY api/package.json ./package.json
USER node
EXPOSE 3001
CMD ["node", "dist/main.js"]
