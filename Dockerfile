FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm install --no-audit --no-fund

COPY shared/ shared/
COPY web/ web/
RUN npm run build --workspace web

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/app/data HOST=0.0.0.0
COPY package.json package-lock.json* ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm install --omit=dev --no-audit --no-fund

COPY shared/ shared/
COPY server/ server/
COPY --from=build /app/web/dist web/dist

EXPOSE 8787
VOLUME ["/app/data"]
CMD ["npm", "run", "start", "--workspace", "server"]
