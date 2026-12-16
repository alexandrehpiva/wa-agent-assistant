#!/usr/bin/env bash
# Host side of the Linux integration run: builds a throwaway Ubuntu 24.04 + systemd image, starts ONE new
# container from it, copies the committed tree (git archive HEAD) in, runs in-container.sh as an ordinary
# user, prints the PASS/FAIL table and removes everything it created (unless --keep).
#
# Usage: scripts/linux-integration/run.sh [--keep]
#   --keep  leave the container and the image in place for debugging (the names are printed)
#
# What was learned about systemd in Docker Desktop (linux/arm64, cgroup v2, linuxkit kernel):
#   docker run --privileged --cgroupns=host --tmpfs /run --tmpfs /run/lock --tmpfs /tmp \
#              -v /sys/fs/cgroup:/sys/fs/cgroup:rw <image> /sbin/init
# gives a working PID 1 systemd; the image sets STOPSIGNAL SIGRTMIN+3 for a clean stop.
set -euo pipefail

KEEP=0
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    -h | --help)
      sed -n '2,13p' "$0"
      exit 0
      ;;
    *)
      echo "unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
RUN_ID="$$"
IMAGE="wa-wsl2-itest-img:${RUN_ID}"
CONTAINER="wa-wsl2-itest-${RUN_ID}"
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wa-wsl2-itest.XXXXXX")"
RESULT_LOG="${LOG_DIR}/in-container.log"
BEFORE="${LOG_DIR}/docker-ps-before.txt"
AFTER="${LOG_DIR}/docker-ps-after.txt"
START_EPOCH="$(date +%s)"
IMAGE_BUILT=0
CONTAINER_CREATED=0

command -v docker > /dev/null || {
  echo "docker not found" >&2
  exit 2
}
docker info > /dev/null 2>&1 || {
  echo "the Docker daemon is not reachable" >&2
  exit 2
}

PNPM_VERSION="$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' "$REPO/package.json")"
test -n "$PNPM_VERSION" || {
  echo "could not read packageManager from package.json" >&2
  exit 2
}

docker ps -a --format '{{.ID}} {{.Names}} {{.Image}}' | sort > "$BEFORE"

cleanup() {
  local rc=$?
  if [ "$KEEP" -eq 1 ]; then
    echo "--keep: container ${CONTAINER} and image ${IMAGE} left in place"
    echo "  shell: docker exec -it -u tester -e XDG_RUNTIME_DIR=/run/user/1000 -e DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus ${CONTAINER} bash"
    echo "  remove: docker rm -f ${CONTAINER} && docker rmi ${IMAGE}"
  else
    if [ "$CONTAINER_CREATED" -eq 1 ]; then
      docker rm -f -v "$CONTAINER" > /dev/null 2>&1 || true
    fi
    if [ "$IMAGE_BUILT" -eq 1 ]; then
      docker rmi "$IMAGE" > /dev/null 2>&1 || true
    fi
    docker ps -a --format '{{.ID}} {{.Names}} {{.Image}}' | sort > "$AFTER"
    if diff -q "$BEFORE" "$AFTER" > /dev/null; then
      echo "cleanup: container list identical before and after (nothing else touched)"
    else
      echo "cleanup: WARNING container list differs from the start:" >&2
      diff "$BEFORE" "$AFTER" >&2 || true
      rc=1
    fi
  fi
  echo "logs: ${LOG_DIR}"
  exit "$rc"
}
trap cleanup EXIT

echo "== building image ${IMAGE}"
docker build --quiet --build-arg "PNPM_VERSION=${PNPM_VERSION}" -t "$IMAGE" "$HERE" > /dev/null
IMAGE_BUILT=1

echo "== starting ${CONTAINER} (privileged, systemd as PID 1, no published ports, no host mounts except cgroup)"
CONTAINER_CREATED=1
docker run -d --name "$CONTAINER" --privileged --cgroupns=host \
  --tmpfs /run --tmpfs /run/lock --tmpfs /tmp \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
  "$IMAGE" /sbin/init > /dev/null

echo "== waiting for systemd"
state=""
for _ in $(seq 1 60); do
  state="$(docker exec "$CONTAINER" systemctl is-system-running 2> /dev/null || true)"
  case "$state" in running | degraded) break ;; esac
  sleep 1
done
case "$state" in
  running | degraded) echo "systemd state: ${state}" ;;
  *)
    echo "systemd did not come up (state: ${state:-none})" >&2
    docker logs "$CONTAINER" 2>&1 | tail -n 30 >&2
    exit 1
    ;;
esac

docker exec "$CONTAINER" loginctl enable-linger tester
for _ in $(seq 1 30); do
  docker exec "$CONTAINER" test -S /run/user/1000/bus 2> /dev/null && break
  sleep 1
done
docker exec "$CONTAINER" test -S /run/user/1000/bus || {
  echo "the user bus of tester did not appear" >&2
  exit 1
}

echo "== copying the committed tree (git archive HEAD) and the in-container script"
docker exec -u tester "$CONTAINER" mkdir -p /home/tester/wa-src
git -C "$REPO" archive HEAD | docker exec -i -u tester "$CONTAINER" tar -x -C /home/tester/wa-src
docker cp "$HERE/in-container.sh" "${CONTAINER}:/home/tester/in-container.sh"
docker exec -u root "$CONTAINER" chown tester:tester /home/tester/in-container.sh

echo "== running in-container.sh as tester (output below)"
set +e
docker exec -u tester \
  -e HOME=/home/tester \
  -e XDG_RUNTIME_DIR=/run/user/1000 \
  -e DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus \
  "$CONTAINER" bash /home/tester/in-container.sh 2>&1 | tee "$RESULT_LOG"
set -e

END_EPOCH="$(date +%s)"
echo
echo "================ SUMMARY ================"
grep -E '^\[(PASS|FAIL|KNOWN)\]' "$RESULT_LOG" || true
passed="$(grep -c '^\[PASS\]' "$RESULT_LOG" || true)"
failed="$(grep -c '^\[FAIL\]' "$RESULT_LOG" || true)"
finished="$(grep -c '^IN_CONTAINER_DONE' "$RESULT_LOG" || true)"
known="$(grep -c '^\[KNOWN\]' "$RESULT_LOG" || true)"
echo "PASS=${passed} FAIL=${failed} KNOWN-DEFECTS=${known} duration=$((END_EPOCH - START_EPOCH))s"
if [ "$finished" -ne 1 ]; then
  echo "the in-container script did not reach its end" >&2
  exit 1
fi
if [ "$failed" -ne 0 ] || [ "$passed" -eq 0 ]; then
  exit 1
fi
