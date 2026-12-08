FROM node:24-slim
ENV NODE_ENV=production
# Codex CLI for AI judging on the ChatGPT subscription (AI_PROVIDER=codex). ca-certificates for its HTTPS client.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* \
  && npm install -g @openai/codex@0.174.0 && npm cache clean --force
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node src ./src
COPY --chown=node:node config/profile.example.yaml ./config/profile.example.yaml
USER node
CMD ["node", "src/main.ts"]
