import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgileClient } from "../agile/agileClient.js";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerAllTools } from "./registry.js";
import { registerJiraGetIssueChangelog } from "./jiraGetIssueChangelog.js";

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonBody(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const cloudConfig: JiraConfig = {
  baseUrl: "https://example.atlassian.net",
  apiToken: "test-token",
  email: "user@example.com",
  instanceType: "cloud",
  providersConfigPath: null,
};

const serverConfig: JiraConfig = {
  baseUrl: "https://jira.example.com",
  apiToken: "test-token",
  email: null,
  instanceType: "server",
  providersConfigPath: null,
};

function makeContext(config: JiraConfig): ToolContext {
  const profile = new InstanceProfile({ ...config });
  const client = new RestClient({ ...config }, profile);
  return {
    config,
    profile,
    client,
    agile: new AgileClient(client, profile),
  };
}

type ToolResult = { content: [{ text: string }]; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;
interface ToolConfig {
  description?: string;
  inputSchema?: Record<string, { safeParse: (value: unknown) => { success: boolean; data?: unknown } }>;
}

function captureHandler(config: JiraConfig): Handler {
  const holder: { handler?: Handler } = {};
  const server = {
    registerTool(_name: string, _config: unknown, handler: Handler) {
      holder.handler = handler;
    },
  };
  registerJiraGetIssueChangelog(server as never, makeContext(config));
  return (args) => holder.handler!(args);
}

function captureRegistry(ctx: ToolContext): {
  configs: Record<string, ToolConfig>;
} {
  const configs: Record<string, ToolConfig> = {};
  const server = {
    registerTool(name: string, config: unknown, handler: Handler) {
      void handler;
      configs[name] = config as ToolConfig;
    },
  };
  registerAllTools(server as never, ctx);
  return { configs };
}

const textOf = (res: { content: [{ text: string }] }): unknown =>
  JSON.parse(res.content[0].text);

describe("jira_get_issue_changelog — tools/list schema", () => {
  it("registers 36 tools and exposes the changelog schema with defaults and cap", () => {
    const { configs } = captureRegistry(makeContext(cloudConfig));
    expect(Object.keys(configs)).toHaveLength(36);
    const config = configs.jira_get_issue_changelog;
    expect(config).toBeDefined();
    expect(config?.description).toContain("changelog");

    const issueKey = config?.inputSchema?.issueKey;
    expect(issueKey?.safeParse("ABC-123").success).toBe(true);
    expect(issueKey?.safeParse("").success).toBe(false);
    expect(issueKey?.safeParse(undefined).success).toBe(false);

    const startAt = config?.inputSchema?.startAt;
    expect(startAt?.safeParse(undefined)).toEqual({ success: true, data: 0 });
    expect(startAt?.safeParse(-1).success).toBe(false);

    const maxResults = config?.inputSchema?.maxResults;
    expect(maxResults?.safeParse(undefined)).toEqual({ success: true, data: 25 });
    expect(maxResults?.safeParse(100).success).toBe(true);
    expect(maxResults?.safeParse(101).success).toBe(false);
  });
});

describe("jira_get_issue_changelog — Cloud", () => {
  it("uses GET api/3/issue/{key}/changelog with startAt and maxResults", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        values: [
          {
            id: "101",
            created: "2026-01-14T10:33:00.000+0000",
            author: { accountId: "acc-1", displayName: "Ada Lovelace" },
            items: [
              { field: "status", fieldtype: "jira", from: "1", fromString: "Open", to: "2", toString: "Done" },
            ],
          },
        ],
        total: 11,
        startAt: 5,
        maxResults: 5,
        isLast: false,
      }),
    );
    const handler = captureHandler(cloudConfig);
    const res = await handler({ issueKey: "CI-1", startAt: 5, maxResults: 5 });
    expect(res.isError).toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(
      "https://example.atlassian.net/rest/api/3/issue/CI-1/changelog?startAt=5&maxResults=5",
    );
    expect(init.method ?? "GET").toBe("GET");

    const body = textOf(res) as Record<string, unknown>;
    expect(body.issueKey).toBe("CI-1");
    expect(body.source).toBe("changelog-endpoint");
    expect(body.total).toBe(11);
    expect(body.startAt).toBe(5);
    expect(body.maxResults).toBe(5);
    expect(body.hasMore).toBe(true);
    expect(body.nextStartAt).toBe(6);
  });
});

describe("jira_get_issue_changelog — Server/DC", () => {
  it("uses GET api/2/issue/{key}/changelog when supported", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        values: [],
        total: 0,
        startAt: 0,
        maxResults: 25,
        isLast: true,
      }),
    );
    const handler = captureHandler(serverConfig);
    const res = await handler({ issueKey: "OCT-1" });
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as [URL];
    expect(String(url)).toBe(
      "https://jira.example.com/rest/api/2/issue/OCT-1/changelog?startAt=0&maxResults=25",
    );
    const body = textOf(res) as Record<string, unknown>;
    expect(body.source).toBe("changelog-endpoint");
    expect(body.hasMore).toBe(false);
    expect(body.nextStartAt).toBeNull();
  });

  it("falls back to expand=changelog on 404 and marks the result truncated", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(404, { errorMessages: ["Not found"] }))
      .mockResolvedValueOnce(
        jsonBody(200, {
          key: "OCT-1",
          fields: { summary: "Legacy issue" },
          changelog: {
            startAt: 0,
            maxResults: 100,
            total: 1,
            histories: [
              {
                id: "77",
                created: "2026-01-01T09:00:00.000+0000",
                author: { name: "jdoe", displayName: "John Doe" },
                items: [
                  { field: "assignee", fieldtype: "jira", from: null, fromString: null, to: "jdoe", toString: "John Doe" },
                ],
              },
            ],
          },
        }),
      );
    const handler = captureHandler(serverConfig);
    const res = await handler({ issueKey: "OCT-1", startAt: 0, maxResults: 25 });
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl] = fetchMock.mock.calls[0] as [URL];
    const [secondUrl] = fetchMock.mock.calls[1] as [URL];
    expect(String(firstUrl)).toBe(
      "https://jira.example.com/rest/api/2/issue/OCT-1/changelog?startAt=0&maxResults=25",
    );
    expect(String(secondUrl)).toBe(
      "https://jira.example.com/rest/api/2/issue/OCT-1?expand=changelog&fields=summary",
    );

    const body = textOf(res) as {
      source: string;
      truncated: boolean;
      note: string;
      histories: Array<Record<string, unknown>>;
      total: number;
      hasMore: boolean;
      nextStartAt: number | null;
    };
    expect(body.source).toBe("expand");
    expect(body.truncated).toBe(true);
    expect(body.note).toContain("expand=changelog");
    expect(body.total).toBe(1);
    expect(body.hasMore).toBe(false);
    expect(body.nextStartAt).toBeNull();
    expect(body.histories).toHaveLength(1);
    expect(body.histories[0]?.id).toBe("77");
    expect(body.histories[0]?.author).toEqual({ name: "jdoe", displayName: "John Doe" });
  });

  it("does not fall back on 403", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(403, { errorMessages: ["You do not have permission"] }),
    );
    const handler = captureHandler(serverConfig);
    const res = await handler({ issueKey: "OCT-1" });
    expect(res.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = textOf(res) as { error: { code: string } };
    expect(body.error.code).toBe("JIRA_403");
  });
});

describe("jira_get_issue_changelog — mapping, truncation, pagination and errors", () => {
  it("maps histories/items and tolerates missing GDPR author details", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        values: [
          {
            id: 5,
            created: "2026-01-14T10:33:00.000+0000",
            author: {},
            items: [
              { field: "summary", fieldtype: "jira", fromString: "Old", toString: "New" },
              { field: "labels" },
            ],
          },
          {
            id: "6",
            created: "2026-01-15T10:33:00.000+0000",
            items: [{ field: "priority", fieldtype: "jira", from: "3", fromString: "Low", to: "2", toString: "High" }],
          },
        ],
        total: 2,
        startAt: 0,
        maxResults: 25,
        isLast: true,
      }),
    );
    const handler = captureHandler(cloudConfig);
    const res = await handler({ issueKey: "CI-1" });
    expect(res.isError).toBeUndefined();
    const body = textOf(res) as {
      histories: Array<{
        id: string;
        created: string;
        author: Record<string, unknown>;
        items: Array<Record<string, unknown>>;
      }>;
    };
    expect(body.histories).toHaveLength(2);
    expect(body.histories[0]?.id).toBe("5");
    expect(body.histories[0]?.author).toEqual({});
    expect(body.histories[0]?.items).toEqual([
      { field: "summary", fieldType: "jira", fromString: "Old", toString: "New" },
      { field: "labels" },
    ]);
    expect(body.histories[1]?.author).toEqual({});
    expect(body.histories[1]?.items[0]).toEqual({
      field: "priority",
      fieldType: "jira",
      from: "3",
      fromString: "Low",
      to: "2",
      toString: "High",
    });
  });

  it("truncates long fromString/toString values to 200 chars", async () => {
    const longFrom = "f".repeat(260);
    const longTo = "t".repeat(300);
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        values: [
          {
            id: "9",
            created: "2026-01-14T10:33:00.000+0000",
            author: { accountId: "acc-1" },
            items: [{ field: "description", fromString: longFrom, toString: longTo }],
          },
        ],
        total: 1,
        startAt: 0,
        maxResults: 25,
        isLast: true,
      }),
    );
    const handler = captureHandler(cloudConfig);
    const res = await handler({ issueKey: "CI-1" });
    const body = textOf(res) as {
      histories: Array<{ items: Array<{ fromString: string; toString: string }> }>;
    };
    const item = body.histories[0]!.items[0]!;
    expect(item.fromString).toBe("f".repeat(200));
    expect(item.toString).toBe("t".repeat(200));
    expect(item.fromString.length).toBeLessThanOrEqual(200);
    expect(item.toString.length).toBeLessThanOrEqual(200);
  });

  it("reports hasMore/nextStartAt on pages and hasMore=false on the last page", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonBody(200, {
          values: [{ id: "1", items: [] }, { id: "2", items: [] }],
          total: 3,
          startAt: 0,
          maxResults: 2,
          isLast: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, {
          values: [{ id: "3", items: [] }],
          total: 3,
          startAt: 2,
          maxResults: 2,
          isLast: true,
        }),
      );
    const handler = captureHandler(cloudConfig);
    const first = textOf(await handler({ issueKey: "CI-1", startAt: 0, maxResults: 2 })) as {
      hasMore: boolean;
      nextStartAt: number | null;
      histories: unknown[];
    };
    expect(first.hasMore).toBe(true);
    expect(first.nextStartAt).toBe(2);
    expect(first.histories).toHaveLength(2);

    const second = textOf(await handler({ issueKey: "CI-1", startAt: 2, maxResults: 2 })) as {
      hasMore: boolean;
      nextStartAt: number | null;
      histories: unknown[];
    };
    expect(second.hasMore).toBe(false);
    expect(second.nextStartAt).toBeNull();
    expect(second.histories).toHaveLength(1);
  });

  it("surfaces JIRA_404 and JIRA_403 from the Cloud changelog endpoint", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(404, { errorMessages: ["Issue does not exist"] }));
    const handler = captureHandler(cloudConfig);
    const notFound = await handler({ issueKey: "CI-404" });
    expect(notFound.isError).toBe(true);
    const nfBody = textOf(notFound) as { error: { code: string; message: string } };
    expect(nfBody.error.code).toBe("JIRA_404");
    expect(nfBody.error.message).toContain("does not exist");

    fetchMock.mockResolvedValueOnce(
      jsonBody(403, { errorMessages: ["You do not have permission to view this issue"] }),
    );
    const forbidden = await handler({ issueKey: "CI-403" });
    expect(forbidden.isError).toBe(true);
    const fbBody = textOf(forbidden) as { error: { code: string } };
    expect(fbBody.error.code).toBe("JIRA_403");
  });
});
