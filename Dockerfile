# Stage 1: Builder
FROM node:22.12-alpine AS builder
WORKDIR /app

# Copy configuration and source files needed for build
# Assumes the Docker build context is the 'filesystem-server' directory
COPY package.json package-lock.json ./
COPY tsconfig.json tsconfig.base.json ./
COPY index.ts constants.ts path-utils.ts lib.ts ./

# Install ALL dependencies (including dev) needed for build
# Use cache mount for faster subsequent builds
RUN --mount=type=cache,target=/root/.npm npm install

# Build the TypeScript code using the script defined in package.json
RUN npm run build

# Stage 2: Release
FROM node:22-alpine AS release
WORKDIR /app

# Copy only necessary artifacts from builder stage
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/package-lock.json ./package-lock.json

ENV NODE_ENV=production

# Install ONLY production dependencies using package-lock.json
# Ensures a clean production node_modules directory
RUN npm ci --ignore-scripts --omit-dev

# Run the server using the built JavaScript file
ENTRYPOINT ["node", "./dist/index.js"]