# Headless in-cluster BLAST (cli/). The browser app is built separately for GitHub Pages.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY cli ./cli
USER node
CMD ["node", "cli/blast.mjs"]
