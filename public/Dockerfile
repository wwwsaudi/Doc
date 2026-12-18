FROM node:22-slim
WORKDIR /app
COPY server.js package.json ./
COPY public ./public
ENV PORT=3000 DATA_DIR=/data
EXPOSE 3000
CMD ["node","server.js"]
