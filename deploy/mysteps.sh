#!/bin/sh
# Run from any directory. All state belongs to this installation.
set -eu
cd "$(dirname "$0")/.."
image=node:24-bookworm-slim
cli() { docker compose run --rm --no-deps -T mysteps node tools/setup.mjs "$@"; }
case "${1:-help}" in
  init)
    docker compose version >/dev/null
    docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -w /work "$image" node tools/setup.mjs prepare
    mkdir -p data
    docker run --rm -v "$PWD/data:/data" "$image" sh -c 'chown node:node /data && chmod 700 /data'
    ;;
  configure) docker compose build mysteps && cli configure ;;
  users) docker compose build mysteps && cli users ;;
  check) cli check ;;
  start) docker compose up -d --build ;;
  status) docker compose ps ;;
  subscribe|unsubscribe) cli "$1" "${2:-}" ;;
  observe|live)
    mode=$1
    if [ "$mode" = live ]; then cli check; fi
    docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -w /work "$image" node -e '
      const fs=require("node:fs"), mode=process.argv[1], text=fs.readFileSync(".env","utf8");
      if(!/^MYSTEPS_MODE=.*$/m.test(text))throw Error("В .env отсутствует MYSTEPS_MODE");
      fs.writeFileSync(".env",text.replace(/^MYSTEPS_MODE=.*$/m,"MYSTEPS_MODE="+mode));
    ' "$mode"
    docker compose up -d --no-deps --force-recreate mysteps
    ;;
  *) echo "Команды: init, users, configure, check, start, status, subscribe --apply, observe, live, unsubscribe --apply" ;;
esac
