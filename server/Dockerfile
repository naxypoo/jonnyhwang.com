FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY server.js ./

ENV NODE_ENV=production
ENV PORT=8787
ENV UDP_PORT=40000

EXPOSE 8787/tcp
EXPOSE 40000/udp

CMD ["node", "server.js"]
