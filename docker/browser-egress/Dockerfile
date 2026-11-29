# The automation browser's egress proxy (policy.mjs, server.mjs): no dependencies, plain node.
FROM node:22-alpine
WORKDIR /app
COPY docker/browser-egress/policy.mjs docker/browser-egress/server.mjs ./
USER node
EXPOSE 3128
HEALTHCHECK --interval=15s --timeout=5s --retries=5 --start-period=5s \
  CMD node -e "require('node:net').connect(3128, '127.0.0.1').on('connect', () => process.exit(0)).on('error', () => process.exit(1))"
CMD ["node", "server.mjs"]
