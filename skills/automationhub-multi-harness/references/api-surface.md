# AutomationHub API Surface

## Table of Contents

- Result envelope
- CLI commands
- JSON-RPC methods
- Safety-sensitive surfaces
- Exit codes
- Files and artifacts

## Result Envelope

Successful CLI output:

```json
{
  "ok": true,
  "command": "edge.js",
  "startedAt": "ISO timestamp",
  "finishedAt": "ISO timestamp",
  "source": "edge-current-profile",
  "strategy": "apple-events-js",
  "artifacts": [],
  "warnings": []
}
```

Failure output:

```json
{
  "ok": false,
  "command": "app.smoke",
  "error": {
    "code": "invalid_request",
    "message": "Human-readable failure",
    "remediation": "Concrete next step",
    "retrySafe": false
  },
  "reason": "invalid_request"
}
```

Reserved result keys are stripped from successful payload data: `ok`, `command`, `startedAt`, `finishedAt`, `source`, `strategy`, `artifacts`, `warnings`, `error`, `reason`.

## CLI Commands

Health and permissions:

```bash
automationctl doctor --json
automationctl permissions status --json
automationctl permissions prompt --json
```

App/window inventory:

```bash
automationctl apps list --json
automationctl windows list --json
automationctl windows list --active --json
automationctl windows list --bundle-id com.example.App --json
automationctl windows active --json
```

Edge:

```bash
automationctl edge tabs [--domain <domain>] [--url-contains <text>] [--title-contains <text>] [--active] [--all] --json
automationctl edge activate --url-contains <text> [--first] --json
automationctl edge open <url> [--reuse-tab] --json
automationctl edge js 'document.title' --json
automationctl edge read-active [--max-chars <n>] --json
```

AX, screenshot, and input:

```bash
automationctl ax snapshot [--active|--bundle-id <id>] [--max-depth <n>] [--max-children <n>] [--keep-ax-artifact] --json
automationctl ax search [--active|--bundle-id <id>] [--role <AXRole>] [--label-contains <text>] [--value-contains <text>] [--description-contains <text>] [--identifier <id>] --json
automationctl screen screenshot [--full-screen] --json
automationctl input click --x <points> --y <points> --json
automationctl input type --text <text> --json
automationctl input hotkey --keys command+shift+4 --json
automationctl wait until [--domain <domain>] [--url-contains <text>] [--title-contains <text>] [--timeout-ms <n>] --json
```

LinkedIn:

```bash
automationctl linkedin notifications --json
automationctl linkedin post --text <exact-text> --dry-run --json
automationctl linkedin post --text <exact-text> --confirm-public-write --json
```

App QA:

```bash
automationctl app snapshot --bundle-id <id> --json
automationctl app smoke --project <xcodeproj> --scheme <scheme> --json
automationctl app smoke --workspace <xcworkspace> --scheme <scheme> --json
automationctl app smoke --project <xcodeproj> --scheme <scheme> --test --destination <destination> --bundle-id <id> --json
automationctl app smoke --project <xcodeproj> --scheme <scheme> --bundle-id <id> --app-path <app> [--tap-id <id>] [--type-id <id> --text <text>] --json
```

Workflows:

```bash
automationctl workflow validate --file <workflow.yaml> --json
automationctl workflow run notification-check --json
automationctl workflow run --file <workflow.yaml> --json
automationctl workflow install-launchd notification-check --interval-minutes 60 --dry-run --json
automationctl workflow last notification-check --json
```

Supported workflow YAML:

```yaml
name: notification-check
command: linkedin.notifications
```

## JSON-RPC Methods

Invoke:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"permissions.status"}' | ./bin/AutomationHub
```

Methods:

```text
permissions.status
permissions.prompt
apps.list
windows.list
edge.tabs.list
edge.tabs.activate
edge.navigate
edge.js.eval
ax.snapshot
screen.screenshot
input.click
input.type
input.hotkey
wait.until
```

Common selector params:

```json
{
  "domain": "linkedin.com",
  "urlContains": "/notifications",
  "titleContains": "Notifications",
  "active": true,
  "first": true
}
```

Example Edge tab list:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"edge.tabs.list","params":{"domain":"linkedin.com"}}' | ./bin/AutomationHub
```

Example read-only JS:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"edge.js.eval","params":{"source":"document.title"}}' | ./bin/AutomationHub
```

## Safety-Sensitive Surfaces

Keep these invariants unless the user explicitly asks to redesign the safety model:

- Broad `edge tabs` and `edge.tabs.list` hide tab details by default.
- Generic user Edge JS is read-only and allowlisted.
- Secret-bearing browser state is never extracted by generic JS helpers.
- LinkedIn post text is exact input only; no generated or inferred text submission.
- Public writes log content hashes by default, not full text.
- Screenshots are scoped by default and fail closed when active-window bounds are unavailable.
- AX fallback for LinkedIn notifications is redacted and non-persistent unless artifacts are explicitly kept.
- Workflow failures preserve artifacts and still return nonzero CLI exit status.

## Exit Codes

```text
0 success
1 expected workflow failure
2 missing permissions
3 target not found
4 verification failed
5 invalid or unsafe request
```

## Files and Artifacts

Important source files:

```text
src/cli.ts
src/automationhub.ts
src/edge.ts
src/linkedin.ts
src/primitives.ts
src/screen.ts
src/workflows.ts
src/app.ts
src/permissions.ts
src/artifacts.ts
src/errors.ts
src/types.ts
```

Artifact locations:

```text
~/.automationhub/runs/manual/<timestamp>-<command>/events.ndjson
~/.automationhub/runs/manual/<timestamp>-<command>/result.json
~/.automationhub/runs/<workflow>/<timestamp>/result.json
~/.automationhub/runs/<workflow>/<timestamp>/summary.md
~/.automationhub/latest/<workflow>.json
~/.automationhub/latest/<workflow>.md
```

