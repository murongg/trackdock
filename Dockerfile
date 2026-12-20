# syntax=docker/dockerfile:1.7
ARG RUST_IMAGE=rust:1-slim-bookworm

# Stage 1: Build React + TanStack + beUI frontend bundle
FROM node:22-alpine AS web-builder
RUN corepack enable
WORKDIR /app/web
COPY web/package.json web/pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts
COPY web ./
RUN pnpm build

# Stage 2: Build single Rust binary with embedded web/dist
FROM ${RUST_IMAGE} AS rust-builder
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY migrations ./migrations
COPY --from=web-builder /app/web/dist ./web/dist
RUN --mount=type=cache,id=cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=cargo-git,target=/usr/local/cargo/git \
    --mount=type=cache,id=cargo-target-${TARGETARCH},target=/app/target \
    cargo build --release -p trackdock-server && \
    cp /app/target/release/trackdock /usr/local/bin/trackdock

# Stage 3: Minimal production runtime (~35 MB)
FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 trackdock \
    && mkdir -p /data && chown trackdock:trackdock /data
WORKDIR /app
COPY --from=rust-builder /usr/local/bin/trackdock /usr/local/bin/trackdock
USER trackdock
VOLUME ["/data"]
EXPOSE 3000
ENV TRACKDOCK_BIND=0.0.0.0:3000 \
    TRACKDOCK_DATA_DIR=/data
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD curl -fsS http://127.0.0.1:3000/healthz || exit 1
ENTRYPOINT ["trackdock"]
CMD ["serve"]
