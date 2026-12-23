# syntax=docker/dockerfile:1
FROM ghcr.io/compn3rd/pi-web:1.202612.6@sha256:9a0d5fbd3c84cba55848dbdecc5b5f99603ba23d26dfeac95922a1a2e390c0e6 AS base
USER root
RUN mkdir -p /data/home /data/config/pi-web /data/pi-web /data/pi-agent /projects /opt/lab && chown -R 1000:1000 /data /projects /opt/lab
WORKDIR /opt/lab

FROM base AS probe
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64
RUN npm install --prefix /opt/lab --no-fund --no-audit @playwright/cli@0.1.1 playwright@1.58.2 && npx playwright install chromium --only-shell
COPY lab/*.mjs ./
USER 1000:1000
CMD ["node","provider.mjs"]

FROM base AS build
WORKDIR /opt/build
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src/ src/
RUN npm run build
COPY extension/ extension/
COPY server/ server/
COPY README.md LICENSE ./
COPY docs/ docs/
RUN npm pack --ignore-scripts --pack-destination /tmp

FROM base AS machine
WORKDIR /opt/fleet
COPY --from=build /tmp/compn3rd-pi-web-fleet-graph-*.tgz ./fleet.tgz
RUN npm install --ignore-scripts --no-audit --no-fund ./fleet.tgz @jmfederico/pi-web@1.202612.6
COPY lab/init.mjs /opt/lab/init.mjs
USER 1000:1000
WORKDIR /projects
CMD ["node","/opt/lab/init.mjs"]
