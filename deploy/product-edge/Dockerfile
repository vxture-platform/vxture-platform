# @package @vxture/product-edge
# @layer Infrastructure
# @category deployment
# @author AI-Generated
# @date 2026-12-01
ARG NODE_IMAGE
FROM ${NODE_IMAGE}
RUN apk add --no-cache flock
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY route-snapshot.mjs reconcile.mjs ./
RUN mkdir /state && chown node:node /state
USER node
CMD ["flock","--nonblock","--no-fork","/state/controller.lock","node","reconcile.mjs"]
