FROM node:22-bookworm AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM ubuntu:24.04 AS slicer
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl
WORKDIR /opt
RUN curl -fsSL --retry 3 -o studio.AppImage https://github.com/bambulab/BambuStudio/releases/download/v02.09.02.65/BambuStudio_ubuntu24.04-v02.09.02.65-20261208142859.AppImage \
 && echo '7a94fed5e851157dd6ec18877a7657dd6d6407284c592736d3144555ed5bc04c  studio.AppImage' | sha256sum -c - \
 && chmod +x studio.AppImage && ./studio.AppImage --appimage-extract

FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates xvfb xauth fonts-dejavu-core libwebkit2gtk-4.1-0 libgtk-3-0t64 \
    libgstreamer1.0-0 libgl1 libgl1-mesa-dri libglu1-mesa libdbus-1-3 libnss3 libasound2t64 \
 && rm -rf /var/lib/apt/lists/* && mkdir -p /app/data && chown ubuntu:ubuntu /app/data
COPY --from=slicer /opt/squashfs-root /opt/bambustudio
COPY --from=build /usr/local/bin/node /usr/local/bin/node
# AppImage extraction can leave root-only directories and launcher permissions.
RUN chmod -R a+rX /opt/bambustudio \
 && chmod a+rx /opt/bambustudio/AppRun /opt/bambustudio/bin/bambu-studio
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY scripts/check-slicer.mjs ./scripts/
ENV NODE_ENV=production HOME=/home/ubuntu LIBGL_ALWAYS_SOFTWARE=1
USER ubuntu
RUN LD_LIBRARY_PATH=/opt/bambustudio/bin ldd /opt/bambustudio/bin/bambu-studio && node scripts/check-slicer.mjs
EXPOSE 3000
CMD ["node", "dist/main.js"]
