# Ubuntu 24.04 with systemd as PID 1, an ordinary user and the toolchain the product needs.
# Test image only: it grants the user passwordless sudo so the run can remove and reinstall an apt package.
FROM ubuntu:24.04

ARG NODE_MAJOR=24
ARG PNPM_VERSION
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      systemd systemd-sysv dbus dbus-user-session libpam-systemd sudo \
      git curl ca-certificates procps lsof bubblewrap socat xz-utils expect \
 && rm -rf /var/lib/apt/lists/*

# Node from the official tarball; the archive is verified against SHASUMS256.txt served by nodejs.org over TLS.
RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in arm64) node_arch=arm64 ;; amd64) node_arch=x64 ;; *) echo "unsupported arch $arch" >&2; exit 1 ;; esac; \
    base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"; \
    cd /tmp; \
    curl -fsSL "$base/SHASUMS256.txt" -o SHASUMS256.txt; \
    file="$(grep -o "node-v[0-9.]*-linux-${node_arch}\.tar\.xz" SHASUMS256.txt | head -n 1)"; \
    test -n "$file"; \
    curl -fsSL "$base/$file" -o "$file"; \
    grep " $file\$" SHASUMS256.txt | sha256sum -c -; \
    tar -xJf "$file" -C /usr/local --strip-components=1; \
    rm -f "$file" SHASUMS256.txt; \
    node --version

RUN test -n "$PNPM_VERSION" && npm install -g "pnpm@${PNPM_VERSION}" && pnpm --version

# Ubuntu 24.04 ships an "ubuntu" user with uid 1000: the test user takes that uid.
RUN userdel -r ubuntu \
 && useradd --create-home --uid 1000 --shell /bin/bash tester \
 && echo 'tester ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/tester \
 && chmod 0440 /etc/sudoers.d/tester

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
