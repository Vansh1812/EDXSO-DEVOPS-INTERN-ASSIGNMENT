FROM node:20-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn*

COPY src ./src

USER node

EXPOSE 3000

CMD ["node", "src/index.js"]
