# syntax=docker/dockerfile:1.27.1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e
# The frontend that reads this file, pinned like the base image below.
# Refresh with `docker buildx imagetools inspect docker/dockerfile:1`.

# The base is pinned by digest as well as by tag, so a rebuild later gets this
# runtime rather than whatever `24-alpine` has moved to. Base image patches
# then arrive only when this line is bumped on purpose. Refresh it with
#
#   docker buildx imagetools inspect node:24-alpine
#
# The digest names the multi-platform index, so it resolves on linux/amd64
# and linux/arm64 alike.
ARG NODE_IMAGE=node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

# ----------------------------------------------------------- prod-deps
# Production dependencies only: yaml, openid-client and @node-rs/argon2.
# pnpm installs only the optional package that matches the CPU and libc it
# runs on, so argon2's musl binary for the image's architecture comes out.
#
# pnpm comes from corepack at the version package.json names, and only this
# stage has it. pnpm's own records of the install are deleted: they hold the
# time it ran, and nothing at run time reads them.
FROM ${NODE_IMAGE} AS prod-deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable pnpm
RUN --mount=type=cache,id=accounts-pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm install --prod --frozen-lockfile --store-dir /pnpm/store \
 && rm -f node_modules/.modules.yaml node_modules/.pnpm-workspace-state-v1.json

# ------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app

# Settings that are the same everywhere. No secret is ever an ARG or ENV here:
# both are recorded in the image. The OIDC client secret arrives at run time
# as a file, and OIDC_CLIENT_SECRET_FILE names it.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

# npm, npx, corepack and yarn ship with the base image. This one runs a single
# `node` command and needs none of them, and a package installer next to the
# app is the first thing anyone with code execution reaches for.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

# Only src/ and the production node_modules. dev/ (with the development
# sign-in shortcut), test/ and fixtures/ are never copied, and .dockerignore
# keeps them out of the build context as well. The files stay owned by root,
# so the app, running as 1000, can read its own code but not change it.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

# uid and gid 1000: the `node` user in this image. With Authelia, set `user`
# in the compose file to whoever owns users.yml and the database folder.
USER 1000:1000
EXPOSE 3000

# /healthz answers before the host check, so this works by IP from inside.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "src/main.ts"]
