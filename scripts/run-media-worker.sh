#!/usr/bin/env bash
# @info - Runs the media worker container against this machine's dev stack.
#
# The container cannot reach 127.0.0.1 (that is itself), so the env it reads is a
# copy of .env.development with the loopback host swapped for the Docker gateway.
# The copy holds the same secrets, so it is gitignored like the original and is
# rewritten on every start.
#
# Usage: scripts/run-media-worker.sh [up|down|logs]
set -euo pipefail
cd "$(dirname "$0")/.."

SOURCE_ENV="${SOURCE_ENV:-.env.development}"
DOCKER_ENV=".env.docker"

prepare_env() {
  # @info - The dev env carries a literal "\n" marker line that compose's env
  # parser rejects, so those lines are dropped from the copy.
  sed 's/127\.0\.0\.1/host.docker.internal/g; s/localhost/host.docker.internal/g' \
    "$SOURCE_ENV" | grep -v '^\\n' >"$DOCKER_ENV"
}

case "${1:-up}" in
  up)
    prepare_env
    WORKER_ENV_FILE="$DOCKER_ENV" docker compose -f docker-compose.media.yml up -d --build
    docker compose -f docker-compose.media.yml logs -f --tail 40
    ;;
  down)
    docker compose -f docker-compose.media.yml down
    ;;
  logs)
    docker compose -f docker-compose.media.yml logs -f --tail 40
    ;;
  *)
    echo "usage: $0 [up|down|logs]" >&2
    exit 1
    ;;
esac
