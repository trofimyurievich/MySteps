FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node package.json bindings.example.json server.mjs .env.example ./
COPY --chown=node:node lib lib
COPY --chown=node:node workflows workflows
COPY --chown=node:node web web
COPY --chown=node:node tools/setup.mjs tools/setup.mjs
COPY --chown=node:node tools/recover.mjs tools/recover.mjs
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4175
CMD ["node","server.mjs"]
