# syntax=docker/dockerfile:1

# --- build the server and the web app ---------------------------------------
FROM node:22-trixie-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY web/package.json web/
RUN npm ci

COPY backend backend
COPY web web
RUN npm run build

# --- build nsjail, the sandbox that runs submitted code -----------------------
FROM debian:trixie-slim AS nsjail

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    autoconf bison ca-certificates flex g++ gcc git libnl-route-3-dev \
    libprotobuf-dev libtool make pkg-config protobuf-compiler \
  && rm -rf /var/lib/apt/lists/*

RUN git clone --depth 1 --branch 3.6 --recurse-submodules --shallow-submodules \
    https://github.com/google/nsjail.git /nsjail \
  && make -C /nsjail

# --- runtime image ------------------------------------------------------------
FROM node:22-trixie-slim

# Compilers and interpreters for contest code, plus nsjail's runtime libraries.
# Perl comes with build-essential, and JavaScript runs on the image's Node.
# Free Pascal is its compiler and core units only (63 MB; `fpc` would add
# its IDE and every unit, about 670 MB).
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    fp-compiler-3.2.2 \
    fp-units-rtl-3.2.2 \
    golang-go \
    libnl-route-3-200 \
    libprotobuf32t64 \
    openjdk-21-jdk-headless \
    php-cli \
    pike8.0-core \
    python3 \
    pypy3 \
    ruby \
    rustc \
    util-linux \
  && rm -rf /var/lib/apt/lists/*

# Go's standard library, compiled once. In the jail a compile has no
# writable build cache, so it links against these instead (see
# DEFAULT_GO_LIBRARY_DIR in backend/src/sandbox/languages.ts). These are the
# packages contest code uses, with what they need: 45 MB. For the whole
# library (about 160 MB), list `std` instead of the packages.
RUN mkdir -p /usr/local/lib/icpc-go \
  && ln -s "$(go env GOTOOLDIR)" /usr/local/lib/icpc-go/tool \
  && HOME=/tmp/go-home CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS= \
    GOCACHE=/usr/local/lib/icpc-go/cache \
    go list -deps -export -f '{{if .Export}}packagefile {{.ImportPath}}={{.Export}}{{end}}' \
      bufio bytes cmp container/heap container/list container/ring encoding/binary \
      encoding/json errors fmt hash/crc32 hash/fnv io io/ioutil iter log maps math \
      math/big math/bits math/cmplx math/rand math/rand/v2 os reflect regexp runtime \
      runtime/debug slices sort strconv strings sync sync/atomic text/tabwriter time \
      unicode unicode/utf16 unicode/utf8 \
    > /usr/local/lib/icpc-go/importcfg \
  && rm -rf /tmp/go-home \
  && chmod -R a+rX /usr/local/lib/icpc-go

# Kotlin is optional: its compiler needs about 1 GB of memory per compile.
# Build with `--build-arg KOTLIN_VERSION=2.1.0` and run with ENABLE_KOTLIN=1.
ARG KOTLIN_VERSION=""
RUN if [ -n "$KOTLIN_VERSION" ]; then \
    apt-get update \
    && apt-get install -y --no-install-recommends curl unzip \
    && curl -fsSL -o /tmp/kotlinc.zip \
      "https://github.com/JetBrains/kotlin/releases/download/v${KOTLIN_VERSION}/kotlin-compiler-${KOTLIN_VERSION}.zip" \
    && unzip -q /tmp/kotlinc.zip -d /opt \
    && rm -rf /tmp/kotlinc.zip /var/lib/apt/lists/*; \
  fi

WORKDIR /app/backend

ENV NODE_ENV=production
ENV PORT=3001
ENV RUNNER_MODE=nsjail
ENV RUNNER_WORK_DIR=/run/icpc

COPY package.json package-lock.json /app/
COPY backend/package.json /app/backend/
COPY web/package.json /app/web/
RUN cd /app && npm ci --omit=dev --workspace backend

COPY --from=build /app/backend/dist ./dist
# A precompiled bits/stdc++.h for C++17. For other C++ standards, name their
# profiles too (about 100 MB each), e.g. `... icpc-pch cpp17-release cpp20-release`.
RUN node dist/sandbox/buildPch.js /usr/local/lib/icpc-pch
COPY --from=build /app/web/dist /app/web/dist
COPY --from=nsjail /nsjail/nsjail /usr/local/bin/nsjail
COPY backend/sandbox /app/sandbox

RUN chmod +x /app/sandbox/entrypoint.sh && mkdir -p data/rooms

EXPOSE 3001

# Starts as root to delegate a cgroup subtree, then drops to the `node` user.
ENTRYPOINT ["/app/sandbox/entrypoint.sh"]
CMD ["node", "dist/index.js"]
