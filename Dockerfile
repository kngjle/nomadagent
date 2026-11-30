# Cloud Run·일반 서버 공용 이미지: `gcloud run deploy --source .` 가 이 파일을 쓰고,
# `ownagent` 의 server 구성도 같은 번들을 그대로 올린다.
#
# 빌드 단계도 `npm ci` 도 없다 — 저장소에서 `npm run build` 가 만든 fat 번들
# `dist/node-server.mjs` 하나가 서버의 전부이고, 런타임 의존성은 그 안에 들어 있다.
FROM node:22-slim

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0

COPY dist/node-server.mjs ./dist/node-server.mjs

# Cloud Run 은 이 포트로 트래픽을 보낸다(PORT 환경변수를 주입한다).
EXPOSE 8080

# 대화는 Firestore(OWN_STORAGE=firestore) 에 있다. 디스크는 비어 있어도 된다.
CMD ["node", "dist/node-server.mjs"]
