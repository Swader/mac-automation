import type { Artifact, ErrorPayload, ExitCode } from "./types";

const EXIT_BY_ERROR: Record<string, ExitCode> = {
  permission_missing_accessibility: 2,
  permission_missing_screen_recording: 2,
  permission_missing_automation: 2,
  edge_not_running: 3,
  edge_not_installed: 3,
  target_tab_not_found: 3,
  selector_not_found: 3,
  verification_failed: 4,
  composer_text_mismatch: 4,
  submission_not_verified: 4,
  ambiguous_target: 5,
  unsafe_write: 5,
  invalid_request: 5,
  edge_js_apple_events_disabled: 1,
  login_required: 1
};

export class AutomationError extends Error {
  code: string;
  remediation: string;
  retrySafe: boolean;
  exitCode: ExitCode;
  details?: Record<string, unknown>;
  artifacts?: Artifact[];

  constructor(input: {
    code: string;
    message: string;
    remediation: string;
    retrySafe?: boolean;
    exitCode?: ExitCode;
    details?: Record<string, unknown>;
    artifacts?: Artifact[];
  }) {
    super(input.message);
    this.name = "AutomationError";
    this.code = input.code;
    this.remediation = input.remediation;
    this.retrySafe = input.retrySafe ?? false;
    this.exitCode = input.exitCode ?? EXIT_BY_ERROR[input.code] ?? 1;
    if (input.details) this.details = input.details;
    if (input.artifacts) this.artifacts = input.artifacts;
  }

  toPayload(): ErrorPayload {
    return {
      code: this.code,
      message: this.message,
      remediation: this.remediation,
      retrySafe: this.retrySafe,
      ...(this.details ? { details: this.details } : {}),
      ...(this.artifacts ? { artifacts: this.artifacts } : {})
    };
  }
}

export function expectedErrorFromUnknown(error: unknown): AutomationError {
  if (error instanceof AutomationError) return error;
  if (error instanceof Error) {
    return new AutomationError({
      code: "unexpected_error",
      message: error.message,
      remediation: "Run again with --verbose. If the failure repeats, inspect the generated events log.",
      retrySafe: true,
      exitCode: 1
    });
  }
  return new AutomationError({
    code: "unexpected_error",
    message: String(error),
    remediation: "Run again with --verbose. If the failure repeats, inspect the generated events log.",
    retrySafe: true,
    exitCode: 1
  });
}

export function edgeJsDisabledError(message?: string): AutomationError {
  return new AutomationError({
    code: "edge_js_apple_events_disabled",
    message:
      message ??
      "Microsoft Edge rejected JavaScript execution from Apple Events.",
    remediation:
      "In Edge, enable JavaScript from Apple Events from the developer menu, then rerun the command. Read-only commands can use Accessibility or OCR fallback when available.",
    retrySafe: true,
    exitCode: 1
  });
}
