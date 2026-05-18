# PRD: Current-Profile macOS Automation Hub

## 1. Purpose

Build a local macOS automation tool that lets Codex or another LLM reliably inspect and operate the user's real desktop state, especially the existing logged-in Microsoft Edge profile, while using lower-risk structured automation for normal testing.

The tool should make repeated tasks such as "check LinkedIn notifications", "summarize Gmail", "post this exact text", and "test the Swift app UI" fast, deterministic, auditable, and token-efficient. It should avoid long screenshot dumps in LLM threads by returning compact JSON plus optional artifacts.

## 2. Product Principles

- Use the user's existing logged-in browser/profile when the task depends on real sessions, real tabs, or real notification state.
- Prefer structured APIs and browser/app protocols over visual automation whenever possible.
- Keep focus stealing acceptable but controlled; this tool is expected to run when the user is away.
- Treat public writes and account actions as privileged operations with explicit inputs, dry-run support, and audit logs.
- Return compact machine-readable results by default; save screenshots and traces as files referenced by path only when needed.
- Keep the system local-first. Do not expose a network server outside localhost.

## 3. Scope

### In Scope

- A CLI named `automationctl`.
- A local helper service or app named `AutomationHub` that owns macOS permissions.
- Microsoft Edge current-profile tab discovery, activation, navigation, DOM extraction when allowed, Accessibility extraction, screenshots, typing, and clicking.
- Reusable workflow commands for LinkedIn notifications and posting.
- A general "current active app/window" inspection API.
- Swift app testing support via Xcode/XCUITest/XcodeBuildMCP conventions.
- Local scheduling hooks for notification checks via `launchd`.
- Structured logs, redaction, screenshots on failure, and JSON reports.

### Out of Scope for MVP

- Fully autonomous account actions without an explicit command.
- Cross-machine remote control.
- Cloud-hosted dashboards.
- Bypassing CAPTCHAs, bot-detection, platform rate limits, or terms-of-service restrictions.
- Password extraction, cookie dumping, or keychain scraping.
- Maintaining a second logged-in browser profile as the primary automation path.

## 4. Target Users

- Primary: the local user who wants Codex to operate personal workflows through the same macOS session and browser profile they use.
- Secondary: Codex/dev LLM agents that need a stable, compact local control plane.
- Tertiary: app-development workflows that need real UI smoke tests and visual confirmation.

## 5. Architecture

Use a layered control-plane architecture:

1. Service APIs and connectors
   - Gmail/Calendar/GitHub/etc. when available.
   - Used before browser automation for lower-risk structured data.

2. Logged-out or test browser automation
   - Codex native browser / Playwright MCP / Playwright CLI.
   - Used for local web apps, public sites, clean repros, and non-personal sessions.

3. Current-profile Edge bridge
   - AppleScript for tab/window enumeration and URL navigation.
   - JavaScript via Apple Events when enabled in Edge.
   - macOS Accessibility API for UI tree, buttons, text fields, and browser chrome.
   - Quartz/CoreGraphics for clicks, typing, screenshots, and coordinate fallback.
   - OCR/vision fallback only when DOM and Accessibility are insufficient.

4. Native app test lane
   - XCUITest and XcodeBuildMCP for Swift/iOS/macOS apps.
   - Stable accessibility identifiers are required for app-owned controls.

## 6. Recommended Implementation Stack

### CLI and Orchestration

- TypeScript running on Bun for `automationctl` command parsing, JSON formatting, workflow recipes, and shell integration.
- Swift package or small signed Swift app for privileged macOS UI operations.
- JSON-RPC over stdin/stdout for CLI-to-helper communication in MVP.
- Optional localhost HTTP API later, bound to `127.0.0.1` only, protected by a random local token file.

### Native macOS Helper

The helper should be a signed app or command-line tool that requests:

- Accessibility permission for reading UI trees and sending trusted UI actions.
- Screen Recording permission for screenshots.
- Automation permission to control Microsoft Edge and System Events.

The helper should expose primitives:

- `permissions.status`
- `permissions.prompt`
- `apps.list`
- `windows.list`
- `edge.tabs.list`
- `edge.tabs.activate`
- `edge.navigate`
- `edge.js.eval`
- `ax.snapshot`
- `screen.screenshot`
- `input.click`
- `input.type`
- `input.hotkey`
- `wait.until`

### Why a Helper Instead of Raw Shell Every Time

Raw AppleScript and ad hoc `screencapture` calls are slow and token-expensive. A helper can cache app/window metadata, normalize Retina coordinates, apply redaction, use stable timeouts, and return concise JSON. It also centralizes macOS permission prompts and failure messages.

## 7. CLI Contract

All commands must support:

- `--json` for machine-readable output.
- `--verbose` for debug metadata.
- `--artifact-dir <path>` for screenshots/traces.
- `--dry-run` for write-capable workflows.
- `--require-confirmation` for public writes unless the command includes exact user-provided content.
- Exit codes:
  - `0`: success
  - `1`: expected workflow failure
  - `2`: missing permissions
  - `3`: target not found
  - `4`: verification failed
  - `5`: unsafe or ambiguous request

Example commands:

```bash
automationctl permissions status --json
automationctl edge tabs --json
automationctl edge tabs --domain linkedin.com --json
automationctl edge activate --url-contains linkedin.com/notifications --json
automationctl edge open https://www.linkedin.com/notifications/ --reuse-tab --json
automationctl edge js 'document.title' --json
automationctl edge read-active --max-chars 12000 --json
automationctl linkedin notifications --json
automationctl linkedin post --text "Exact text" --dry-run --json
automationctl linkedin post --text "Exact text" --json
automationctl app snapshot --bundle-id com.example.MyApp --json
automationctl workflow run notification-check --json
```

## 8. Data Model

### Common Result

```json
{
  "ok": true,
  "command": "linkedin.notifications",
  "startedAt": "2026-05-18T12:00:00+02:00",
  "finishedAt": "2026-05-18T12:00:04+02:00",
  "source": "edge-current-profile",
  "strategy": "apple-events-js",
  "artifacts": [],
  "warnings": []
}
```

### Notification Result

```json
{
  "ok": true,
  "hasNotifications": true,
  "unreadCountVisible": 3,
  "items": [
    {
      "source": "linkedin",
      "kind": "reaction",
      "actor": "Name redacted unless requested",
      "summary": "Someone reacted to your post",
      "age": "1h",
      "isUnread": true,
      "url": null
    }
  ],
  "readMethod": "dom",
  "artifacts": [
    {
      "type": "screenshot",
      "path": "/path/to/artifacts/linkedin-notifications-20260518.png",
      "retention": "debug-only"
    }
  ]
}
```

### Write Result

```json
{
  "ok": true,
  "action": "linkedin.post",
  "target": "verified LinkedIn profile",
  "submittedTextHash": "sha256:...",
  "submittedTextPreview": "Posting test...",
  "verified": true,
  "verification": {
    "method": "visible-toast-and-feed-card",
    "message": "Post successful"
  },
  "artifacts": []
}
```

## 9. Edge Current-Profile Requirements

### Tab Discovery

- Enumerate Edge windows and tabs via AppleScript.
- Return window index, tab index, title, URL, active state, and bounds.
- Support privacy-preserving filters so broad tab lists are not printed unless requested.
- Provide selectors:
  - `--domain linkedin.com`
  - `--url-contains /notifications`
  - `--title-contains Notifications`
  - `--active`

### Tab Activation and Navigation

- Activate an existing matching tab if found.
- Optionally open a new tab in the current profile.
- Preserve existing tabs unless the user explicitly asks to close one.
- Wait for title/URL stabilization after navigation.

### JavaScript Evaluation

- Use Edge AppleScript `execute javascript` only when the Edge setting is enabled.
- Detect the disabled state and return a clear remediation message.
- Generic JS snippets must be read-only by default. Mutations must go through a workflow-specific write command with verification.
- Return JSON-serializable values. If the result is too large, save it to an artifact file and return a summary.

### Accessibility Fallback

- Read browser chrome and webpage accessibility trees when exposed.
- Search by AX role, label, value, description, and bounds.
- Return normalized screen coordinates in points and screenshot coordinates in pixels.
- Do not dump unrelated UI trees by default.

### Screenshot/OCR Fallback

- Capture the active window or a bounded region, not the whole desktop, unless explicitly requested.
- Automatically account for Retina scaling and capture origin.
- Optionally use OCR or LLM vision, but return compact extracted text.
- Delete debug screenshots after successful runs unless `--keep-artifacts` is set.

## 10. LinkedIn MVP Workflows

### `linkedin.notifications`

Goal: report whether there are visible LinkedIn notifications and summarize them.

Flow:

1. Find or open `https://www.linkedin.com/notifications/` in current Edge profile.
2. Wait until the page is loaded enough to identify logged-in vs logged-out state.
3. Try DOM extraction using Apple Events JS.
4. If JS is unavailable, try Accessibility extraction.
5. If AX is insufficient, capture scoped screenshot and use OCR/vision.
6. Return compact JSON with visible notification count, unread indicators, age, actor, type, and summary.
7. Save a markdown summary for scheduled checks.

Acceptance criteria:

- If logged in, returns top visible notifications in under 10 seconds on a stable network.
- If logged out, returns `ok:false`, `reason:"login_required"`.
- Does not print unrelated tabs, cookies, messages, or profile details.
- Does not mark notifications read unless the page itself does so by viewing.

### `linkedin.post`

Goal: post exact user-provided text from the user's profile.

Flow:

1. Require `--text`.
2. Reject empty text and text over a configurable length.
3. Open feed composer in current Edge profile.
4. Verify account identity visible in composer.
5. Insert exact text.
6. Verify visible composer text matches exactly.
7. If `--dry-run`, stop and return ready-to-post state.
8. Submit.
9. Verify success via toast, feed card, or post permalink.

Acceptance criteria:

- Never posts generated text unless the command includes exact final text.
- Dry run leaves composer open or closes it based on `--close-after-dry-run`.
- Non-dry-run verifies the post appears or returns `verification_failed`.
- Captures failure artifact but deletes success screenshots unless configured otherwise.

## 11. Swift App Testing Requirements

### App-Owned Testability

For SwiftUI apps built by Codex:

- Add stable `.accessibilityIdentifier(...)` to primary controls, navigation items, lists, forms, toolbars, empty/error states, destructive confirmations, and key content regions.
- Avoid relying only on visible copy for test selectors.
- Keep identifiers stable across copy changes.

### Test Execution

Use XcodeBuildMCP/XCUITest as the primary lane:

- Build and run simulator/macOS app.
- Capture screenshot.
- Snapshot UI hierarchy.
- Tap/type by accessibility id or label.
- Collect logs.
- Attach screenshots on failure.

Example app QA command:

```bash
automationctl app smoke --project ./App.xcodeproj --scheme App --json
```

The tool may delegate to XcodeBuildMCP when available instead of reimplementing simulator interaction.

## 12. Permissions and Setup UX

### Required macOS Permissions

- Accessibility: required for AX tree and input events.
- Screen Recording: required for screenshots.
- Automation: required to control Microsoft Edge and System Events.

### Setup Command

```bash
automationctl doctor --json
automationctl permissions prompt
```

Doctor must check:

- Edge is installed and scriptable.
- Edge current profile can enumerate tabs.
- Edge JS from Apple Events is enabled or disabled.
- Accessibility trust status.
- Screen Recording availability.
- `screencapture` works.
- Retina scale conversion is correct.
- Optional OCR engine availability.
- XcodeBuildMCP availability.
- Playwright/Codex browser availability.

## 13. Safety and Privacy

- Default output redacts personal names for broad checks unless the workflow requires them and the user requested that category.
- Never print cookies, localStorage, auth headers, password fields, or hidden tokens.
- Never scrape Keychain.
- Do not expose localhost API beyond loopback.
- Public write commands must log:
  - command
  - timestamp
  - exact provided text hash
  - target service
  - verification outcome
- Public write commands must not log full text unless `--log-content` is set.
- Screenshots must be scoped and short-lived by default.

## 14. Scheduling

Support scheduled workflows through `launchd`, not a custom always-on scheduler in MVP.

Example:

```bash
automationctl workflow install-launchd notification-check --interval-minutes 60
automationctl workflow run notification-check --json
automationctl workflow last notification-check --json
```

Scheduled output locations:

- `~/.automationhub/runs/<workflow>/<timestamp>/result.json`
- `~/.automationhub/runs/<workflow>/<timestamp>/summary.md`
- `~/.automationhub/latest/<workflow>.json`
- `~/.automationhub/latest/<workflow>.md`

## 15. Observability

Each run should produce:

- `result.json`
- `events.ndjson`
- optional `screenshot-before.png`
- optional `screenshot-after.png`
- optional `ax-snapshot.json`
- optional `dom-extract.json`

The final CLI output should remain compact and link to artifacts by path.

## 16. Error Handling

Common error codes:

- `permission_missing_accessibility`
- `permission_missing_screen_recording`
- `edge_not_running`
- `edge_not_installed`
- `edge_js_apple_events_disabled`
- `login_required`
- `target_tab_not_found`
- `selector_not_found`
- `composer_text_mismatch`
- `submission_not_verified`
- `ambiguous_target`
- `unsafe_write`

Every error must include:

- human-readable message
- remediation
- whether retry is safe
- relevant artifact paths

## 17. Milestones

### Milestone 1: Doctor and Edge Basics

- Implement `automationctl doctor`.
- Enumerate Edge tabs.
- Activate/open Edge tabs.
- Detect JS Apple Events setting.
- Capture current Edge window screenshot.
- Normalize Retina coordinates.

### Milestone 2: Read-Only LinkedIn

- Implement `linkedin.notifications`.
- DOM path if JS is enabled.
- Screenshot/vision fallback if JS is disabled.
- JSON and markdown outputs.

### Milestone 3: Write-Capable LinkedIn

- Implement `linkedin.post --text --dry-run`.
- Implement exact-text verification before submit.
- Implement submit and post-success verification.
- Add write audit log.

### Milestone 4: Swift App QA

- Add `app snapshot`, `app smoke`, and XcodeBuildMCP delegation.
- Provide a sample SwiftUI app with accessibility identifiers.
- Add fixture tests for hierarchy parsing and tap targeting.

### Milestone 5: Scheduling and Recipes

- Add workflow YAML support.
- Add launchd installation.
- Add `workflow last`.
- Add notification-check recipe.

## 18. Test Plan

### Unit Tests

- AppleScript output parsing.
- Coordinate conversion.
- Redaction.
- Result JSON schemas.
- Workflow recipe validation.
- Error classification.

### Integration Tests

- Edge tab enumeration on a controlled local profile.
- JS disabled detection.
- Screenshot capture and artifact cleanup.
- AX snapshot parsing on a local test app/window.
- LinkedIn workflow dry-runs should be manually gated and skipped in CI.

### Manual Acceptance Tests

1. With Edge already logged into LinkedIn, run:
   `automationctl linkedin notifications --json`
2. Verify compact notification JSON without unrelated tab leakage.
3. Run:
   `automationctl linkedin post --text "Posting test from mac-automation." --dry-run --json`
4. Verify composer text exactly matches and no post is submitted.
5. Run the same command without `--dry-run`.
6. Verify successful post toast or feed card.
7. Run `automationctl workflow install-launchd notification-check --interval-minutes 60`.
8. Verify latest JSON/Markdown files update.

## 19. Open Questions

- Should the helper be a menu-bar app, a launch agent, or CLI-only for MVP?
- Should screenshots be deleted immediately on success or retained for a short TTL?
- Should names in notification summaries be redacted by default or shown for explicitly requested notification workflows?
- Should public writes always require an extra `--confirm-public-write` flag, even when exact text is supplied?
- Should the Edge JS Apple Events setting be automatically enabled by setup, or only detected with manual instructions?

## 20. References

- Chromium AppleScript JavaScript setting: https://www.chromium.org/developers/applescript/
- Microsoft Edge DevTools Protocol: https://learn.microsoft.com/en-us/microsoft-edge/devtools/protocol/
- Chrome remote-debugging security change: https://developer.chrome.com/blog/remote-debugging-port
- Playwright BrowserType and persistent contexts: https://playwright.dev/docs/api/class-browsertype
- Apple Accessibility trusted-process API: https://developer.apple.com/documentation/applicationservices/1459186-axisprocesstrustedwithoptions
- Apple SwiftUI accessibility identifiers: https://developer.apple.com/documentation/swiftui/view/accessibilityidentifier%28_%3Aisenabled%3A%29
