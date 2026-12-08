FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.4 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
ARG VITE_TOS_NETWORK=mainnet
ARG VITE_PUBLIC_ORIGIN=http://localhost:8080
ARG VITE_VALIDATORS_UPTIME_URL=/data/validators-uptime.v1.json
ENV VITE_TOS_NETWORK=${VITE_TOS_NETWORK} \
    VITE_PUBLIC_ORIGIN=${VITE_PUBLIC_ORIGIN} \
    VITE_VALIDATORS_UPTIME_URL=${VITE_VALIDATORS_UPTIME_URL} \
    VITE_TOS_RPC_URL=/tos-rpc \
    VITE_TOS_RPC_TRANSPORT=rest \
    VITE_TOS_SERVICE_API_URL=/tos-service-api \
    VITE_ENABLE_PREVIEW=false
RUN pnpm build

FROM nginx:1.28-alpine
RUN sed -i '/^nginx/s/=.*//' /etc/apk/world \
  && apk del nginx-module-acme nginx-module-geoip nginx-module-image-filter \
    nginx-module-njs nginx-module-xslt \
  && apk upgrade --no-cache \
  && apk add --no-cache --upgrade nginx \
  && mkdir -p /run/nginx
ENV TOS_RPC_UPSTREAM=http://host.docker.internal:8011 \
    TOS_SERVICE_UPSTREAM=http://host.docker.internal:8080 \
    NGINX_ENVSUBST_OUTPUT_DIR=/etc/nginx/http.d
COPY deploy/default.conf.template /etc/nginx/templates/default.conf.template
# Runs before the image's template rendering (20-envsubst-on-templates.sh).
COPY deploy/wallet-rpc-upstream.envsh /docker-entrypoint.d/18-wallet-rpc-upstream.envsh
RUN chmod 0755 /docker-entrypoint.d/18-wallet-rpc-upstream.envsh
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
