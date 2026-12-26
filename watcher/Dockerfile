# Build from the repo root: docker build -f watcher/Dockerfile .
FROM node:24-alpine
WORKDIR /app
COPY watcher/package.json ./
COPY watcher/src ./src
COPY screen/index.html ./screen/
USER node
CMD ["node", "src/main.ts"]
