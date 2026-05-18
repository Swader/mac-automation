# AutomationHub Harnesses

## Table of Contents

- CLI harness
- JSON-RPC helper harness
- Edge current-profile harness
- Accessibility, screenshot, and input harness
- LinkedIn workflow harness
- Swift app smoke harness
- launchd workflow harness
- Artifact and failure handling

## CLI Harness

Use CLI commands when the user wants a complete workflow with artifacts, logs, exit codes, and redacted JSON output.

Run from the repository root:

```bash
bun run automationctl doctor --json
bun run automationctl help --json
bun run automationctl permissions status --json
```

Prefer `--json` so failures include structured `error.code`, `remediation`, `retrySafe`, and artifact paths.

Common global flags:

```text
--json
--verbose
--artifact-dir <path>
--dry-run
--require-confirmation
--confirm-public-write
--keep-artifacts
--log-content
--include-private-details
--close-after-dry-run
--full-screen
--keep-ax-artifact
```

## JSON-RPC Helper Harness

Use `./bin/AutomationHub` when another process needs small primitive calls over stdin/stdout. It is line-oriented JSON-RPC 2.0: one request per line, one response per line.

Example:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"permissions.status"}' | ./bin/AutomationHub
```

Use it for:

- Permission status and prompts.
- Running app/window lists.
- Edge tab listing/activation/navigation/read-only JS.
- AX snapshot, screenshots, clicks, typing, hotkeys, and waits.

Do not assume JSON-RPC is safer than CLI. Keep privacy behavior aligned across both harnesses.

## Edge Current-Profile Harness

Use this when a workflow needs the user's real Microsoft Edge session.

Examples:

```bash
bun run automationctl edge tabs --domain linkedin.com --json
bun run automationctl edge open https://www.linkedin.com/notifications/ --reuse-tab --json
bun run automationctl edge js 'document.title' --json
bun run automationctl edge read-active --max-chars 12000 --json
```

Safety:

- Broad tab listings return counts only unless narrowed or explicitly expanded.
- URLs/titles are redacted by default for broad/private outputs.
- Generic `edge js` is intentionally read-only and allowlisted. Do not re-add arbitrary `--allow-mutate` behavior to user-supplied snippets.
- Edge DOM extraction requires Edge setting: View > Developer > Allow JavaScript from Apple Events.

## Accessibility, Screenshot, and Input Harness

Use after `doctor` confirms Accessibility and Screen Recording.

Examples:

```bash
bun run automationctl apps list --json
bun run automationctl windows active --json
bun run automationctl ax snapshot --active --json
bun run automationctl ax search --active --role AXButton --label-contains Save --json
bun run automationctl screen screenshot --json
bun run automationctl input click --x 120 --y 300 --json
bun run automationctl input type --text 'hello' --json
bun run automationctl input hotkey --keys command+shift+4 --json
```

Screenshot policy:

- Default `screen screenshot` must scope to the active window and fail closed if bounds are unavailable.
- Use `--full-screen` only when the user intentionally asks for full desktop capture.
- Retina and display-origin conversion is handled in `src/screen.ts`; keep tests for mixed-origin coordinate conversion when changing it.

## LinkedIn Workflow Harness

Notifications:

```bash
bun run automationctl linkedin notifications --json
```

Expected order:

1. Open or activate LinkedIn notifications in Edge.
2. Try DOM extraction.
3. Fall back to active-window Accessibility.
4. Fall back to scoped screenshot plus OCR.

Posting:

```bash
bun run automationctl linkedin post --text 'Exact text' --dry-run --json
bun run automationctl linkedin post --text 'Exact text' --dry-run --close-after-dry-run --json
```

Only submit live posts when the user explicitly requests it. For live writes:

```bash
bun run automationctl linkedin post --text 'Exact text' --confirm-public-write --json
```

Do not log full post text unless `--log-content` is explicit. Audit logs should store hashes and outcomes by default.

## Swift App Smoke Harness

Use for local app build/test evidence and app-owned UI checks.

Build-only:

```bash
bun run automationctl app smoke --project ./App.xcodeproj --scheme App --json
```

Simulator XCTest lane:

```bash
bun run automationctl app smoke \
  --project ./App.xcodeproj \
  --scheme App \
  --test \
  --destination 'platform=iOS Simulator,name=iPhone 17' \
  --bundle-id com.example.App \
  --json
```

macOS app AX lane:

```bash
bun run automationctl app smoke \
  --project ./App.xcodeproj \
  --scheme App \
  --bundle-id com.example.App \
  --app-path /Applications/App.app \
  --tap-id sample.saveButton \
  --json
```

Rules:

- Add stable SwiftUI `.accessibilityIdentifier(...)` values to controls before relying on tap/type automation.
- If `--tap-id` or `--type-id` is supplied, missing targets are command failures, not warnings.
- `--type-id` requires `--text`.
- `--test` writes an `.xcresult` artifact when using `xcodebuild test`.
- Simulator screenshot/log capture is best-effort after a successful simulator build/test.

## launchd Workflow Harness

Use for recurring notification checks:

```bash
bun run automationctl workflow install-launchd notification-check --interval-minutes 60 --dry-run --json
bun run automationctl workflow install-launchd notification-check --interval-minutes 60 --json
bun run automationctl workflow run notification-check --json
bun run automationctl workflow last notification-check --json
```

Rules:

- Always inspect dry-run output first.
- Generated plists must use absolute Bun and CLI paths.
- `workflow run` must exit nonzero when the child workflow failed, even if failure artifacts were persisted.
- Latest output lives under `~/.automationhub/latest/`.

## Artifact and Failure Handling

Manual runs write under:

```text
~/.automationhub/runs/manual/<timestamp>-<command>/
```

Scheduled workflows write under:

```text
~/.automationhub/runs/<workflow>/<timestamp>/
~/.automationhub/latest/<workflow>.json
~/.automationhub/latest/<workflow>.md
```

Every meaningful CLI run should produce `events.ndjson` and `result.json`. Use artifact paths in failure responses instead of dumping large screenshots, AX trees, or page text into chat.
