FROM node:22-slim AS builder
WORKDIR /app

# Mismo patrón que apps/envios y apps/wompi (B-2817, parte 5 de B-440).
# corepack en vez de `npm install -g pnpm`: usa exactamente la versión del campo
# `packageManager` del package.json (la deriva a pnpm 11 rompió el build en
# Railway el 2026-08-22 con ERR_PNPM_IGNORED_BUILDS).
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
# `pnpm-workspace.yaml` incluye `apps/*`: con `--frozen-lockfile` pnpm exige el
# manifiesto de TODAS las Apps del workspace aunque esta imagen no las construya.
# AL AÑADIR UNA APP NUEVA HAY QUE AÑADIRLA AQUÍ (lo vigila
# `scripts/check-dockerfiles.mjs`).
COPY packages ./packages
COPY apps/envios/package.json ./apps/envios/package.json
COPY apps/wompi/package.json ./apps/wompi/package.json
COPY apps/mercadopago/package.json ./apps/mercadopago/package.json
COPY apps/facturacion-siigo ./apps/facturacion-siigo

RUN pnpm install --frozen-lockfile

# El paquete compartido se construye ANTES que la App: su package.json apunta a
# ./dist, y sin él `tsc` de la App falla con TS2307.
RUN pnpm --filter @licona/webhook-utils build

# `tsc -p tsconfig.build.json` (rootDir src -> dist) compila también
# src/scripts/: en la imagen los scripts de operación son
# `node dist/scripts/reconciliar.js` y `node dist/scripts/catalogos-siigo.js`.
WORKDIR /app/apps/facturacion-siigo
RUN pnpm run build

FROM node:22-slim AS runner
WORKDIR /app

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages ./packages
COPY apps/envios/package.json ./apps/envios/package.json
COPY apps/wompi/package.json ./apps/wompi/package.json
COPY apps/mercadopago/package.json ./apps/mercadopago/package.json
COPY apps/facturacion-siigo/package.json ./apps/facturacion-siigo/package.json

RUN pnpm install --frozen-lockfile --prod

COPY --from=builder /app/apps/facturacion-siigo/dist ./apps/facturacion-siigo/dist
COPY --from=builder /app/packages/webhook-utils/dist ./packages/webhook-utils/dist

WORKDIR /app/apps/facturacion-siigo

# 3003 es el default de src/index.ts; en Railway manda PORT, que inyecta la plataforma.
EXPOSE 3003
CMD ["node", "dist/index.js"]
