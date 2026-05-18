export type ExitCode = 0 | 1 | 2 | 3 | 4 | 5;

export type ArtifactType =
  | "screenshot"
  | "trace"
  | "json"
  | "markdown"
  | "log"
  | "plist";

export interface Artifact {
  type: ArtifactType;
  path: string;
  retention: "debug-only" | "kept" | "latest" | "audit";
  description?: string;
}

export interface ResultWarning {
  code: string;
  message: string;
  remediation?: string;
}

export interface ErrorPayload {
  code: string;
  message: string;
  remediation: string;
  retrySafe: boolean;
  details?: Record<string, unknown>;
  artifacts?: Artifact[];
}

export interface CommonResult {
  ok: true;
  command: string;
  startedAt: string;
  finishedAt: string;
  source: string;
  strategy: string;
  artifacts: Artifact[];
  warnings: ResultWarning[];
  data?: unknown;
}

export interface FailureResult {
  ok: false;
  command: string;
  startedAt: string;
  finishedAt: string;
  source: string;
  strategy: string;
  artifacts: Artifact[];
  warnings: ResultWarning[];
  error: ErrorPayload;
  reason?: string;
}

export type AutomationResult = CommonResult | FailureResult;

export interface GlobalOptions {
  json: boolean;
  verbose: boolean;
  artifactDir?: string;
  dryRun: boolean;
  requireConfirmation: boolean;
  confirmPublicWrite: boolean;
  keepArtifacts: boolean;
  logContent: boolean;
  includePrivateDetails: boolean;
  closeAfterDryRun: boolean;
}

export interface CommandContext {
  command: string;
  startedAt: string;
  options: GlobalOptions;
  artifacts: Artifact[];
  warnings: ResultWarning[];
  source: string;
  strategy: string;
}

export interface ParsedArgv {
  tokens: string[];
  flags: Map<string, string | boolean>;
}

export interface EdgeTab {
  windowIndex: number;
  tabIndex: number;
  active: boolean;
  title: string;
  url: string;
  bounds: Bounds;
}

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PixelRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TabSelector {
  domain?: string;
  urlContains?: string;
  titleContains?: string;
  active?: boolean;
}

export interface NotificationItem {
  source: "linkedin";
  kind: string;
  actor: string;
  summary: string;
  age: string | null;
  isUnread: boolean;
  url: string | null;
}

export interface NotificationResultData {
  hasNotifications: boolean;
  unreadCountVisible: number | null;
  items: NotificationItem[];
  readMethod: "dom" | "accessibility" | "ocr";
}

export interface WriteAuditEvent {
  command: string;
  timestamp: string;
  targetService: string;
  submittedTextHash: string;
  submittedTextPreview?: string;
  submittedText?: string;
  verificationOutcome: string;
  dryRun: boolean;
}
