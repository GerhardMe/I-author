# The app, and the programs it runs (node, git, LaTeX in bubblewrap) from the same flake as the dev shell.
FROM docker.io/library/node:22-bookworm-slim AS build
WORKDIR /src
RUN npm install -g pnpm@10.22.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
# The names the app may be opened under. Fixed when it is built.
RUN IAUTHOR_DOMAINS='localhost,[::1],write.gerhard.page' pnpm build && pnpm prune --prod

FROM docker.io/nixos/nix:2.31.2 AS runtime
WORKDIR /src
COPY flake.nix flake.lock ./
RUN nix --extra-experimental-features 'nix-command flakes' build path:/src#runtime -o /result \
 && mkdir -p /rootfs/nix/store /rootfs/etc /rootfs/tmp /rootfs/app/.texbuild \
 && nix-store -qR /result | xargs -I{} cp -a {} /rootfs/nix/store/ \
 && ln -s "$(readlink /result)/bin" /rootfs/bin \
 && echo 'iauthor:x:1000:1000::/tmp:/bin/sh' > /rootfs/etc/passwd \
 && echo 'iauthor:x:1000:' > /rootfs/etc/group

FROM scratch
COPY --from=runtime /rootfs /
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY pdfstyles ./pdfstyles
ENV PATH=/bin HOME=/tmp NODE_ENV=production HOST=0.0.0.0 PORT=8080 \
    IAUTHOR_WORKS_DIR=/data/works IAUTHOR_SECRETS_FILE=/data/secrets/secrets.json
USER 1000:1000
EXPOSE 8080
CMD ["node", "dist/server/entry.mjs"]
