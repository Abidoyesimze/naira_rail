FROM node:22-slim
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
ARG SERVICE
ENV SERVICE=${SERVICE}
CMD ["sh", "-c", "pnpm --filter @nairarail/${SERVICE} start"]
