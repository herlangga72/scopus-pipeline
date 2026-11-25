import { resolveAuthorIds, type AuthorCommandOptions } from "./authors.ts";
import { logger } from "../lib/logger.ts";
import { runMultiPipeEmails, type EmailSource } from "../scopus/emails.ts";

const log = logger("cmd:emails");

export interface EmailsCommandOptions extends AuthorCommandOptions {
  sources?: string;
}

const VALID_SOURCES = new Set<EmailSource>(["profile", "openalex", "doc-details"]);

export function parseEmailSources(raw?: string): EmailSource[] {
  if (!raw) return ["profile", "openalex", "doc-details"];
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean) as EmailSource[];
  for (const s of list) {
    if (!VALID_SOURCES.has(s)) {
      throw new Error(`Invalid email source "${s}". Expected one of: profile, openalex, doc-details`);
    }
  }
  return list;
}

export async function runEmailsFetch(options: EmailsCommandOptions = {}): Promise<void> {
  const ids = await resolveAuthorIds(options);
  const sources = parseEmailSources(options.sources);
  log.info(`resolving emails for ${ids.length} author(s) via [${sources.join(" -> ")}]`);
  const records = await runMultiPipeEmails(ids, {
    sources,
    force: options.force,
    launch: options.launch,
    headless: options.headless,
  });
  const ok = records.filter((r) => r.status === "ok").length;
  log.info(`done: ${ok}/${records.length} authors resolved with email`);
}
