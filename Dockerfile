# Builds and runs the stdio MCP server (used by Glama for introspection checks).
FROM node:22-slim
WORKDIR /app
COPY package.json ./
RUN npm install
COPY . .
RUN npm run build
ENTRYPOINT ["node", "dist/server.js"]
