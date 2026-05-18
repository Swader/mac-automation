import { appendFile } from "node:fs/promises";
import { ensureDir, isoNow } from "./artifacts";
import { homePath } from "./system";
import { previewText, sha256 } from "./redaction";
import type { WriteAuditEvent } from "./types";

export async function logPublicWrite(input: {
  command: string;
  targetService: string;
  text: string;
  verificationOutcome: string;
  dryRun: boolean;
  logContent: boolean;
}): Promise<WriteAuditEvent> {
  const dir = homePath(".automationhub/audit");
  await ensureDir(dir, 0o700);
  const path = `${dir}/public-writes.ndjson`;
  const event: WriteAuditEvent = {
    command: input.command,
    timestamp: isoNow(),
    targetService: input.targetService,
    submittedTextHash: sha256(input.text),
    verificationOutcome: input.verificationOutcome,
    dryRun: input.dryRun,
    ...(input.logContent
      ? { submittedTextPreview: previewText(input.text, 120), submittedText: input.text }
      : {})
  };
  await appendFile(path, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  await Bun.$`chmod 600 ${path}`.quiet();
  return event;
}
