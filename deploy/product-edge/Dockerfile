# @package @vxture/product-edge
# @layer Infrastructure
# @category deployment
# @author AI-Generated
# @date 2026-12-01
FROM node:24-alpine
RUN apk add --no-cache flock
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --ignore-scripts --package-lock=false
COPY route-snapshot.mjs reconcile.mjs ./
RUN mkdir /state && chown node:node /state
USER node
CMD ["flock","--nonblock","--no-fork","/state/controller.lock","node","reconcile.mjs"]
