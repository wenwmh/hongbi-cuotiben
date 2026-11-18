FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
COPY lib ./lib
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
RUN mkdir -p /data
VOLUME /data
EXPOSE 3000
CMD ["node", "server.js"]
