FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
RUN mkdir /keys /vault && chown node:node /keys /vault && chmod 700 /keys /vault
ADD axioth-cli.tar.gz /opt/
ENV AXIOTH_CONFIG_DIR=/tmp/config AXIOTH_DATA_DIR=/tmp/data
USER node
WORKDIR /opt/axioth
ENTRYPOINT ["node", "/opt/axioth/bin/axioth.mjs", "docker-db"]
