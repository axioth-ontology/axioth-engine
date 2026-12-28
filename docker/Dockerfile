FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
RUN mkdir /work /keys /vault && chown node:node /work /keys /vault && chmod 700 /work /keys /vault
ADD axioth-cli.tar.gz /opt/
ENV AXIOTH_CONFIG_DIR=/opt/config AXIOTH_DATA_DIR=/work/data
RUN mkdir /opt/config && chown node:node /opt/config
USER node
WORKDIR /opt/axioth
RUN node /opt/axioth/bin/axioth.mjs store install
ENTRYPOINT ["node", "/opt/axioth/bin/axioth.mjs", "docker-db"]
