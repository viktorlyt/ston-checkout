FROM node:24-slim AS builder

WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm ci && npm run build

WORKDIR /app/examples/checkout-demo
COPY examples/checkout-demo/package.json examples/checkout-demo/package-lock.json examples/checkout-demo/tsconfig.json ./
COPY examples/checkout-demo/src ./src
RUN npm ci && npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/examples/checkout-demo/package.json ./examples/checkout-demo/package.json
COPY --from=builder /app/examples/checkout-demo/dist ./examples/checkout-demo/dist
COPY --from=builder /app/examples/checkout-demo/node_modules ./examples/checkout-demo/node_modules

CMD ["node", "examples/checkout-demo/dist/live-demo.js"]
