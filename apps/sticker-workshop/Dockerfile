FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pil \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY apps/sticker-workshop/album.mjs ./album.mjs
COPY apps/sticker-workshop/cf-access.mjs ./cf-access.mjs
COPY apps/sticker-workshop/llm-search.mjs ./llm-search.mjs
COPY apps/sticker-workshop/member-access.mjs ./member-access.mjs
COPY apps/sticker-workshop/ui.mjs ./ui.mjs
COPY apps/sticker-workshop/server.mjs ./server.mjs

USER node
EXPOSE 18797

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:18797/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "/app/server.mjs"]
