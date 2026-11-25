import { join, resolve } from "node:path";
import { config } from "../config.ts";
import { ensureBrowser } from "../cdp/browser.ts";
import { attach } from "../cdp/client.ts";
import { NetworkRecorder } from "../cdp/network.ts";
import { Page } from "../cdp/page.ts";
import { toCsv } from "../lib/csv.ts";
import { ensureDir, exists, readJson } from "../lib/fsx.ts";
import { logger } from "../lib/logger.ts";
import type { ScopusAuthorProfile } from "./types.ts";

const log = logger("emails");

export const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export type EmailSource = "profile" | "openalex" | "doc-details";

export interface AuthorEmailRecord {
  scopus_id: string;
  name: string;
  email: string;
  emails: string;
  email_source: EmailSource | "";
  affiliation: string;
  orcid: string;
  status: "ok" | "no_email";
}

export function dedupeEmails(candidates: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    const cleaned = raw.trim().replace(/[.,;:)\]]+$/, "");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out;
}

/** Pipe 1: Extract emailAddress from cached Scopus author profile JSON. */
export function extractEmailFromProfile(profile: ScopusAuthorProfile | null): string[] {
  const email = profile?.profile?.emailAddress;
  if (!email) return [];
  const matches = email.match(EMAIL_RE) ?? [];
  return dedupeEmails(matches);
}

/** Pipe 2: Scan OpenAlex works' raw_affiliation_strings for embedded emails. */
export function extractEmailsFromOpenAlexWorks(works: Array<{
  authorships?: Array<{ raw_affiliation_strings?: string[] }>;
}>): string[] {
  const found: string[] = [];
  for (const work of works) {
    for (const authorship of work.authorships ?? []) {
      for (const ras of authorship.raw_affiliation_strings ?? []) {
        const matches = String(ras).match(EMAIL_RE);
        if (matches) found.push(...matches);
      }
    }
  }
  return dedupeEmails(found);
}

/** Pipe 3: Extract target author's email from a Scopus doc-details API response body. */
export function extractEmailFromDocDetails(
  body: { authors?: Array<{ id?: string | number; email?: string }> },
  authorId: string,
): string[] {
  const found: string[] = [];
  for (const item of body.authors ?? []) {
    if (String(item.id ?? "") === String(authorId) && item.email) {
      const matches = String(item.email).match(EMAIL_RE);
      if (matches) found.push(...matches);
    }
  }
  return dedupeEmails(found);
}

export async function fetchOpenAlexEmails(
  orcid: string,
  name: string,
  worksLimit = 25,
): Promise<string[]> {
  let filter = "";
  if (orcid) {
    const cleanOrcid = orcid.replace(/^https?:\/\/orcid\.org\//i, "").trim();
    if (cleanOrcid) filter = `author.orcid:${encodeURIComponent(cleanOrcid)}`;
  }

  if (!filter && name) {
    const searchUrl = `https://api.openalex.org/authors?search=${encodeURIComponent(name)}&per-page=1`;
    const res = await fetch(searchUrl, { headers: { Accept: "application/json" } });
    if (res.ok) {
      const data = (await res.json()) as { results?: Array<{ id?: string }> };
      const oaId = data.results?.[0]?.id;
      if (oaId) filter = `author.id:${encodeURIComponent(oaId)}`;
    }
  }

  if (!filter) return [];

  const worksUrl = `https://api.openalex.org/works?filter=${filter}&per-page=${worksLimit}&select=authorships`;
  const res = await fetch(worksUrl, { headers: { Accept: "application/json" } });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    results?: Array<{ authorships?: Array<{ raw_affiliation_strings?: string[] }> }>;
  };
  return extractEmailsFromOpenAlexWorks(data.results ?? []);
}

export async function fetchDocDetailsEmails(
  page: Page,
  authorId: string,
  articleUrls: string[],
  waitMs = 10_000,
): Promise<string[]> {
  for (const url of articleUrls.slice(0, 5)) {
    const recorder = new NetworkRecorder(
      page.cdp,
      (respUrl) =>
        respUrl.includes("/gateway/doc-details/documents/") &&
        !respUrl.includes("/metrics") &&
        !respUrl.includes("/references") &&
        !respUrl.includes("/citation-count"),
    );
    await recorder.start();
    try {
      try {
        await page.navigate(url);
      } catch (error) {
        // Scopus pages can keep resources loading past readyState=complete;
        // keep polling for the doc-details response instead of failing early.
        log.debug(`navigate did not settle for ${url}`, String(error));
      }
      const deadline = Date.now() + waitMs;
      let processed = 0;
      let sawDocument = false;
      while (Date.now() < deadline) {
        for (; processed < recorder.responses.length; processed++) {
          const entry = recorder.responses[processed];
          if (!entry) continue;
          sawDocument = true;
          if (entry.json && typeof entry.json === "object") {
            const emails = extractEmailFromDocDetails(
              entry.json as { authors?: Array<{ id?: string | number; email?: string }> },
              authorId,
            );
            if (emails.length > 0) return emails;
          }
        }
        // The document payload lists every author; no need to keep waiting
        // for this article once it has been parsed.
        if (sawDocument) break;
        await Bun.sleep(300);
      }
    } finally {
      await recorder.stop();
    }
  }
  return [];
}

export interface ResolveDeps {
  getProfile: (id: string) => Promise<ScopusAuthorProfile | null>;
  getOpenAlexEmails: (orcid: string, name: string) => Promise<string[]>;
  getDocDetailsEmails: (id: string) => Promise<string[]>;
}

/** Multi-pipe cascade: profile -> openalex -> doc-details. */
export async function resolveAuthorEmail(
  scopusId: string,
  sources: EmailSource[],
  deps: ResolveDeps,
): Promise<AuthorEmailRecord> {
  const profile = await deps.getProfile(scopusId);
  const name = profile?.profile?.preferredName ?? "";
  const affiliation = profile?.profile?.currentInstitution?.name ?? "";
  const orcid = profile?.profile?.orcId ?? "";

  let emails: string[] = [];
  let source: EmailSource | "" = "";

  for (const pipe of sources) {
    if (pipe === "profile") {
      emails = extractEmailFromProfile(profile);
    } else if (pipe === "openalex") {
      emails = await deps.getOpenAlexEmails(orcid, name);
    } else if (pipe === "doc-details") {
      emails = await deps.getDocDetailsEmails(scopusId);
    }
    if (emails.length > 0) {
      source = pipe;
      break;
    }
  }

  return {
    scopus_id: scopusId,
    name,
    email: emails[0] ?? "",
    emails: emails.join("; "),
    email_source: source,
    affiliation,
    orcid,
    status: emails.length > 0 ? "ok" : "no_email",
  };
}

export async function loadArticleUrlsForAuthor(authorId: string): Promise<string[]> {
  const docPath = join(config.paths.rawAuthorDocuments, `${authorId}.json`);
  if (!(await exists(docPath))) return [];
  const data = (await readJson<Record<string, unknown>>(docPath).catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!data) return [];

  const items = Array.isArray(data.items)
    ? data.items
    : Array.isArray(data.documents)
      ? data.documents
      : [];
  const urls: string[] = [];
  for (const item of items) {
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const link = rec.link ?? rec.url ?? rec.documentUrl;
      if (typeof link === "string" && link.startsWith("http")) {
        urls.push(link);
      } else if (typeof rec.eid === "string" && rec.eid) {
        urls.push(`${config.scopus.baseUrl}/record/display.uri?eid=${encodeURIComponent(rec.eid)}&origin=AuthorProfile`);
      }
    }
  }
  return urls;
}

export async function runMultiPipeEmails(
  ids: string[],
  options: {
    sources?: EmailSource[];
    force?: boolean;
    launch?: boolean;
    headless?: boolean;
  } = {},
): Promise<AuthorEmailRecord[]> {
  const sources: EmailSource[] = options.sources ?? ["profile", "openalex", "doc-details"];
  const rawEmailsDir = resolve(config.dataDir, "raw/author-emails");
  await ensureDir(rawEmailsDir);
  await ensureDir(config.paths.outDir);

  const browser: { page: Page | null } = { page: null };
  const needBrowser = sources.includes("doc-details");

  const records: AuthorEmailRecord[] = [];
  try {
    for (const id of ids) {
      const cachePath = join(rawEmailsDir, `${id}.json`);
      if (!options.force && (await exists(cachePath))) {
        const cached = await readJson<AuthorEmailRecord>(cachePath);
        records.push(cached);
        continue;
      }

      const record = await resolveAuthorEmail(id, sources, {
        getProfile: async (authorId) => {
          const p = join(config.paths.rawAuthorProfiles, `${authorId}.json`);
          if (!(await exists(p))) return null;
          return readJson<ScopusAuthorProfile>(p).catch(() => null);
        },
        getOpenAlexEmails: (orcid, name) => fetchOpenAlexEmails(orcid, name),
        getDocDetailsEmails: async (authorId) => {
          if (!needBrowser) return [];
          const urls = await loadArticleUrlsForAuthor(authorId);
          if (urls.length === 0) return [];
          if (!browser.page) {
            await ensureBrowser({
              launch: options.launch,
              headless: options.headless,
            });
            const cdp = await attach();
            browser.page = new Page(cdp);
          }
          return fetchDocDetailsEmails(browser.page, authorId, urls);
        },
      });

      await Bun.write(cachePath, JSON.stringify(record, null, 2));
      records.push(record);
      log.info(`${id}: ${record.status}${record.email ? ` (${record.email_source}: ${record.email})` : ""}`);
    }
  } finally {
    if (browser.page) browser.page.close();
  }

  const outCsv = join(config.paths.outDir, "author_emails.csv");
  await Bun.write(
    outCsv,
    toCsv(
      records as unknown as Array<Record<string, unknown>>,
      ["scopus_id", "name", "email", "emails", "email_source", "affiliation", "orcid", "status"],
    ),
  );
  log.info(`wrote ${records.length} rows -> ${outCsv}`);
  return records;
}
