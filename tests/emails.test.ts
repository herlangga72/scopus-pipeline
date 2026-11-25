import { describe, expect, test } from "bun:test";
import {
  extractEmailFromDocDetails,
  extractEmailFromProfile,
  extractEmailsFromOpenAlexWorks,
  resolveAuthorEmail,
} from "../src/scopus/emails.ts";
import { parseEmailSources } from "../src/commands/emails.ts";
import type { ScopusAuthorProfile } from "../src/scopus/types.ts";

describe("email extractors", () => {
  test("extractEmailFromProfile pulls emailAddress", () => {
    const profile: ScopusAuthorProfile = {
      id: "123",
      profile: {
        preferredName: "Jane Doe",
        emailAddress: "jane.doe@ums.ac.id",
      },
    };
    expect(extractEmailFromProfile(profile)).toEqual(["jane.doe@ums.ac.id"]);
    expect(extractEmailFromProfile(null)).toEqual([]);
  });

  test("extractEmailsFromOpenAlexWorks scans raw_affiliation_strings", () => {
    const works = [
      {
        authorships: [
          {
            raw_affiliation_strings: [
              "Department of Informatics, UMS, Indonesia. Email: a.b@ums.ac.id.",
              "Corresponding author: a.b@ums.ac.id; c.d@gmail.com",
            ],
          },
        ],
      },
    ];
    expect(extractEmailsFromOpenAlexWorks(works)).toEqual(["a.b@ums.ac.id", "c.d@gmail.com"]);
  });

  test("extractEmailFromDocDetails matches target authorId only", () => {
    const body = {
      authors: [
        { id: "999", email: "other@example.com" },
        { id: "123", email: "target@ums.ac.id" },
      ],
    };
    expect(extractEmailFromDocDetails(body, "123")).toEqual(["target@ums.ac.id"]);
    expect(extractEmailFromDocDetails(body, "555")).toEqual([]);
  });
});

describe("multi-pipe cascade", () => {
  test("short-circuits on profile hit", async () => {
    let oaCalled = false;
    let docCalled = false;
    const res = await resolveAuthorEmail("123", ["profile", "openalex", "doc-details"], {
      getProfile: async () => ({
        id: "123",
        profile: { preferredName: "Jane", emailAddress: "jane@ums.ac.id" },
      }),
      getOpenAlexEmails: async () => {
        oaCalled = true;
        return ["oa@ums.ac.id"];
      },
      getDocDetailsEmails: async () => {
        docCalled = true;
        return ["doc@ums.ac.id"];
      },
    });
    expect(res.email).toBe("jane@ums.ac.id");
    expect(res.email_source).toBe("profile");
    expect(res.status).toBe("ok");
    expect(oaCalled).toBe(false);
    expect(docCalled).toBe(false);
  });

  test("falls back to openalex then doc-details", async () => {
    let docCalled = false;
    const oaRes = await resolveAuthorEmail("123", ["profile", "openalex", "doc-details"], {
      getProfile: async () => ({ id: "123", profile: { preferredName: "Jane" } }),
      getOpenAlexEmails: async () => ["oa@ums.ac.id"],
      getDocDetailsEmails: async () => {
        docCalled = true;
        return ["doc@ums.ac.id"];
      },
    });
    expect(oaRes.email).toBe("oa@ums.ac.id");
    expect(oaRes.email_source).toBe("openalex");
    expect(docCalled).toBe(false);

    const docRes = await resolveAuthorEmail("123", ["profile", "openalex", "doc-details"], {
      getProfile: async () => ({ id: "123", profile: { preferredName: "Jane" } }),
      getOpenAlexEmails: async () => [],
      getDocDetailsEmails: async () => ["doc@ums.ac.id"],
    });
    expect(docRes.email).toBe("doc@ums.ac.id");
    expect(docRes.email_source).toBe("doc-details");
    expect(docRes.status).toBe("ok");
  });

  test("returns no_email when all pipes miss", async () => {
    const res = await resolveAuthorEmail("123", ["profile", "openalex", "doc-details"], {
      getProfile: async () => null,
      getOpenAlexEmails: async () => [],
      getDocDetailsEmails: async () => [],
    });
    expect(res.email).toBe("");
    expect(res.email_source).toBe("");
    expect(res.status).toBe("no_email");
  });

  test("parseEmailSources validates source names", () => {
    expect(parseEmailSources("profile,openalex")).toEqual(["profile", "openalex"]);
    expect(() => parseEmailSources("profile,invalid")).toThrow();
  });
});
