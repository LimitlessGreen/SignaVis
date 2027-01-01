# Build from the repository root: docker build -f server/Dockerfile --target coordinator .
FROM rust:1-trixie AS build
WORKDIR /src
COPY src-tauri/crates src-tauri/crates
COPY server server
WORKDIR /src/server
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/src/server/target \
    cargo build --release --locked && cp target/release/signavis-coordinator target/release/signavis-worker /usr/local/bin/

FROM debian:trixie-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home signavis

FROM base AS coordinator
COPY --from=build /usr/local/bin/signavis-coordinator /usr/local/bin/
USER signavis
ENV SIGNAVIS_LISTEN=0.0.0.0:8790 SIGNAVIS_DATA_DIR=/data
EXPOSE 8790
ENTRYPOINT ["signavis-coordinator"]
CMD ["serve"]

FROM base AS worker
COPY --from=build /usr/local/bin/signavis-worker /usr/local/bin/
RUN install -d -o signavis /models
USER signavis
ENV SIGNAVIS_BIRDNET_MODEL_DIR=/models/birdnet-v3.0
VOLUME /models
ENTRYPOINT ["signavis-worker"]
