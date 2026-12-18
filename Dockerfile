# keysmith server image: HTTP sources only, every secret from environment variables.
FROM node:22-slim
ENV NODE_ENV=production \
    PORT=8787 \
    KEYSMITH_CONFIG=/data/config/config.json \
    KEYSMITH_DATA=/data/state
WORKDIR /app
# keysmith has no runtime dependencies (the SDKs in package.json are dev-only), so there is nothing to install.
COPY package.json ./
COPY src ./src
COPY deploy/server ./deploy/server
RUN mkdir -p /data/config /data/state && chown -R node:node /data
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "deploy/server/entrypoint.js"]
