# syntax=docker/dockerfile:1
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

# Install Debian security updates not yet included in the pinned base digest.
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# better-sqlite3 13+ ships prebuilt Linux glibc x64/arm64 binaries inside its
# tarball, so --ignore-scripts installs cleanly without Python or build tools.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && bsq=node_modules/better-sqlite3/prebuilds \
    && bsq_keep="linux-$(node -p process.arch).node" \
    && test -f "$bsq/$bsq_keep" \
    && find "$bsq" -maxdepth 1 -type f ! -name "$bsq_keep" -delete \
    && rm -rf /root/.npm package-lock.json node_modules/better-sqlite3/deps node_modules/better-sqlite3/src \
         /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY bin/ ./bin/
COPY src/ ./src/

ENV NODE_ENV=production \
    SEB_CONFIG_HOME=/home/node/.seb

RUN mkdir -p /app/.cache /home/node/.seb \
    && chmod 700 /app/.cache /home/node/.seb \
    && chown -R node:node /app/.cache /home/node/.seb

USER node
VOLUME ["/home/node/.seb"]

ENTRYPOINT ["node", "bin/seb.mjs"]
CMD ["chat"]
