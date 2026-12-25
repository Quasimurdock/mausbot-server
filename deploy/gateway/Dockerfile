# OpenMausBot web gateway: one web identity, one sandbox, one Node 24 process.
# Build from the repository root:
#
#   docker build -f deploy/gateway/Dockerfile -t omb-gateway:0.1.0 .
#
# The base image is pinned by digest. Keep NODE_IMAGE in sync with BASE_DIGEST in
# deploy/gateway/build-image.mjs and docs/verification/web-gateway-image.md.
# Where Docker Hub is unreachable, the same digest through a registry mirror:
#
#   docker build --build-arg NODE_IMAGE=docker.m.daocloud.io/library/node:24-alpine@sha256:315dfd2667ee8871f17e3ff68ceb3712a85c42f50356853103d1d341e7b5fb70 \
#     -f deploy/gateway/Dockerfile -t omb-gateway:0.1.0 .

ARG NODE_IMAGE=docker.m.daocloud.io/library/node:24-alpine@sha256:315dfd2667ee8871f17e3ff68ceb3712a85c42f50356853103d1d341e7b5fb70

# jose is the gateway's only npm dependency (browser JWT verification). The version
# matches package.json; nothing else from the workspace is installed.
FROM ${NODE_IMAGE} AS deps
WORKDIR /deps
RUN npm install --no-audit --no-fund --ignore-scripts --omit=dev jose@6.2.10 \
 && rm -rf /root/.npm /deps/node_modules/jose/dist/types

FROM ${NODE_IMAGE} AS runtime

# 256 MB old space: the gateway is one phone (E2E session, yamux, an HTTP proxy) in a
# sandbox whose default memory is ~485 MB. /tmp is 1777 in the base image.
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=256 \
    HOME=/home/node

WORKDIR /app

COPY --from=deps /deps/node_modules/jose /app/node_modules/jose

# The runtime closure of companion/src/gateway/main.ts: the gateway modules and the
# e2e modules they import. Nothing else from companion/ (no test/, no vectors/,
# no host-side provider/reconcile/state code, no devices.json) enters the image.
COPY companion/package.json /app/companion/package.json
COPY companion/src/gateway/main.ts \
     companion/src/gateway/config.ts \
     companion/src/gateway/health.ts \
     companion/src/gateway/status.ts \
     companion/src/gateway/edge.ts \
     companion/src/gateway/edge-page.ts \
     companion/src/gateway/runtime.ts \
     companion/src/gateway/bridge.ts \
     companion/src/gateway/browser-auth.ts \
     /app/companion/src/gateway/
COPY companion/src/e2e/noise.ts \
     companion/src/e2e/credentials.ts \
     companion/src/e2e/phone.ts \
     companion/src/e2e/session.ts \
     companion/src/e2e/signal.ts \
     companion/src/e2e/webrtc-carrier.ts \
     companion/src/e2e/webrtc-ndc.ts \
     companion/src/e2e/webrtc-werift.ts \
     companion/src/e2e/yamux.ts \
     /app/companion/src/e2e/

# The controller injects the enrollment bundle under /run/omb-gateway (mode 0600).
# Code stays root-owned and read-only to the node user.
RUN mkdir -p /run/omb-gateway \
 && chown node:node /run/omb-gateway \
 && chmod 0700 /run/omb-gateway \
 && chmod -R go-w /app

USER node

EXPOSE 8080 8090

# Health binds 127.0.0.1:8090 by default (config.ts). Node has fetch; the alpine base
# has no curl.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8090/healthz',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["node", "/app/companion/src/gateway/main.ts"]