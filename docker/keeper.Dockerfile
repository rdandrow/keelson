# The keeper's image: the container beside each instance (docs/architecture.md).
# `keelson build` runs this with Keelson's own directory as the build context named
# "keelson". It contains no Claude Code and no project code.
#
# The digest pins the base. Dependabot bumps it (.github/dependabot.yml). Keep the
# Node version the one in .nvmrc.
FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
WORKDIR /opt/keelson
COPY --from=keelson package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=keelson src ./src
COPY --from=keelson schemas ./schemas
USER node
ENTRYPOINT ["node", "/opt/keelson/src/keeper.ts"]
