# AutomationHub Maintenance

## Table of Contents

- Before editing
- API/functionality change protocol
- Test matrix
- Privacy and safety review
- Memory update rules
- Skill update rules

## Before Editing

Read:

```text
README.md
docs/AUTOMATION_TOOL_PRD.md
skills/automationhub-multi-harness/references/api-surface.md
```

Inspect current command output:

```bash
cd /path/to/mac-automation
bun run automationctl help --json
bun run automationctl doctor --json
```

## API/Functionality Change Protocol

For any new or changed command, flag, JSON-RPC method, output field, artifact, exit code, workflow, safety behavior, or helper primitive:

1. Update the implementation.
2. Add or update unit tests in `test/core.test.ts` or a nearby test file.
3. Update `README.md` if user-facing usage changed.
4. Update `references/api-surface.md`.
5. Update `references/harnesses.md` if the way to operate a harness changed.
6. Update persistent memory, if available, at task end with a concise durable lesson or usage note.
7. Run the test matrix below.

Do not rely on nested `ok: false` payloads inside a success result for failed workflows. Persist failure artifacts, then propagate a nonzero command status.

## Test Matrix

Baseline:

```bash
cd /path/to/mac-automation
bun run typecheck
bun test
bash skills/automationhub-multi-harness/scripts/smoke_automationhub.sh
```

Useful live-but-non-mutating checks:

```bash
bun run automationctl doctor --json
bun run automationctl edge js document.title --json
bun run automationctl screen screenshot --json
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"edge.tabs.list"}' | ./bin/AutomationHub
```

Safety regression checks:

```bash
bun run automationctl edge js "document['cookie']" --allow-mutate --json
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"edge.js.eval","params":{"source":"document.body.click()","allowMutate":true}}' | ./bin/AutomationHub
bun run automationctl workflow install-launchd notification-check --interval-minutes 60 --dry-run --json
bun run automationctl app smoke --project ./Missing.xcodeproj --scheme Missing --tap-id save --json
```

Expected safety failures should return nonzero and structured `unsafe_write` or `invalid_request` errors.

## Privacy and Safety Review

Review both CLI and JSON-RPC surfaces for every primitive. Helper paths can bypass CLI safeguards if they are not updated together.

Check:

- Tab data redaction for broad listings.
- Secret preflight and read-only gating for user JS.
- Screenshot scoping and fail-closed behavior.
- AX snapshot persistence and redaction defaults.
- Public write confirmation, exact text verification, and audit-log content policy.
- launchd dry-run and reload semantics.
- Workflow failure exit status after artifact persistence.

## Memory Update Rules

At task end, update persistent memory when:

- Any AutomationHub API or command surface changes.
- Any JSON-RPC method, params, or output shape changes.
- Any safety/privacy invariant changes.
- Any new harness behavior is added.
- A verification or audit lesson should survive context compaction.

Keep memory entries abstract and reusable. Prefer one concise bullet under the closest existing section over adding project-specific run logs.

## Skill Update Rules

Keep this skill useful for a fresh context:

- Put short operating guidance in `SKILL.md`.
- Put detailed commands and examples in `references/api-surface.md`.
- Put workflow and harness selection guidance in `references/harnesses.md`.
- Put change and verification rules in `references/maintenance.md`.
- Regenerate `agents/openai.yaml` only when the skill display name, short description, or default prompt changes.
- Run the skill validator after edits:

```bash
python3 /path/to/skill-creator/scripts/quick_validate.py skills/automationhub-multi-harness
```
