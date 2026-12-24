# 실험: axioth를 컨테이너에서 돌린다. 이미지를 어디에 올리지 않는다. 직접 만들어 쓴다.
#
#   pnpm run build:cli
#   docker build -f docker/Dockerfile -t axioth-local dist/cli
#   docker run --rm -it --network host -v "$PWD:/project" -v shop-axioth-config:/config -v shop-axioth-data:/data axioth-local serve
#
# --network host (Linux의 Docker Engine): axioth serve는 127.0.0.1에만 열리고, 그 127.0.0.1이 곧 이 컴퓨터의 것이다. 다른 컴퓨터에서는 닿지 않는다.
#   -p 127.0.0.1:17880:17880은 쓰지 못한다. 그렇게 하려면 컨테이너 안에서 0.0.0.0에 열어야 하는데, axioth serve는 루프백이 아닌 주소에 열지 않는다. 그 규칙을 풀지 않는다.
# -it: 짝짓기 코드는 터미널에만 나온다. 뒤에 띄워 두면(-d) 그 코드가 Docker의 기록에 남는다.
# 디스크 저장소의 실행 파일은 이미지에 없다. 쓰려면 `… axioth-local store install`을 한 번 실행한다(/config에 남는다).
# 볼륨은 프로젝트마다 따로 둔다: 컨테이너 안에서는 어느 프로젝트나 /project라서, 볼륨을 나눠 쓰면 적재본이 섞인다.
FROM node:24-slim
# 컨테이너 안에서도 관리자로 돌지 않는다. node 사용자는 1000번이다: /project의 파일을 1000번이 읽고 쓸 수 있어야 한다.
RUN mkdir -p /opt/axioth /config /data /project && chown node:node /config /data /project && chmod 700 /config /data
ADD axioth-cli.tar.gz /opt/
ENV AXIOTH_CONFIG_DIR=/config AXIOTH_DATA_DIR=/data
USER node
WORKDIR /project
VOLUME ["/config", "/data"]
ENTRYPOINT ["node", "/opt/axioth/bin/axioth.mjs"]
