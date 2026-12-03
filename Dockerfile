FROM node:24-bookworm-slim AS builder
WORKDIR /srv/qubit
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
COPY tests ./tests
COPY integration ./integration
RUN npm run build

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /srv/qubit
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=builder /srv/qubit/build/src ./build/src
COPY sql ./sql
USER node
EXPOSE 4400
CMD ["node", "build/src/cli.js", "serve"]
