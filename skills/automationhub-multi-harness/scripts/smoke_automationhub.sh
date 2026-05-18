#!/usr/bin/env bash
set -euo pipefail

repo="${AUTOMATIONHUB_REPO:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"
cd "$repo"

run() {
  printf '==> %s\n' "$*"
  "$@"
}

run bun run typecheck
run bun test
run bun run automationctl help --json >/tmp/automationhub-help.json
run bun run automationctl workflow install-launchd notification-check --interval-minutes 60 --dry-run --json >/tmp/automationhub-launchd-dry-run.json

printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"permissions.status"}' | ./bin/AutomationHub >/tmp/automationhub-rpc-permissions.json
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"edge.tabs.list"}' | ./bin/AutomationHub >/tmp/automationhub-rpc-tabs.json

if bun run automationctl edge js "document['cookie']" --allow-mutate --json >/tmp/automationhub-cookie-check.json 2>/tmp/automationhub-cookie-check.err; then
  echo "Expected cookie access check to fail, but it succeeded." >&2
  exit 1
fi

if bun run automationctl app smoke --project ./Missing.xcodeproj --scheme Missing --tap-id save --json >/tmp/automationhub-app-smoke-gate.json 2>/tmp/automationhub-app-smoke-gate.err; then
  echo "Expected app smoke interaction without bundle id to fail, but it succeeded." >&2
  exit 1
fi

echo "AutomationHub smoke checks passed."
