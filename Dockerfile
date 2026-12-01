# The Findr API (backend + Python file parser) as one image. Built by Render from the repo.
FROM node:24-slim

# Python for reading PDF / Word / PowerPoint / Excel files from Drive.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@12.9.1

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN pnpm install --frozen-lockfile --filter backend...

COPY parser/requirements.txt parser/
RUN python3 -m venv parser/.venv && parser/.venv/bin/pip install --no-cache-dir -r parser/requirements.txt
COPY parser parser

COPY backend backend
RUN pnpm --filter backend build

ENV NODE_ENV=production HOST=0.0.0.0
WORKDIR /app/backend
CMD ["node", "dist/api/server.js"]
