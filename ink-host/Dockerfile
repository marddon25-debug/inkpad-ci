# INK Launcher on one always-on machine: a Next.js standalone server.
# Build context: launchpad/web. BUILD_ENV = the public (NEXT_PUBLIC_*) build settings, a file inside the context;
# anything secret is given to the machine at run time, never baked into the image.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG BUILD_ENV=ink.build.env
RUN cp "$BUILD_ENV" .env.production
ENV NEXT_TELEMETRY_DISABLED=1 NEXT_OUTPUT=standalone NEXT_SKIP_TYPECHECK=1 NODE_OPTIONS=--max-old-space-size=6144
RUN npx next build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=8080 HOSTNAME=0.0.0.0
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
COPY --from=build /app/.env.production ./.env.production
EXPOSE 8080
CMD ["node", "server.js"]
