import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgileClient } from "../agile/agileClient.js";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerAllTools } from "./registry.js";
import { registerJiraBatchTransitionIssues } from "./jiraBatchTransitionIssues.js";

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

function empty(status: number): Response {
  return new Response(null, { status });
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
  inputSchema?: Record<
    string,
    { safeParse: (value: unknown) => { success: boolean } }
  >;
}

function captureHandler(config: JiraConfig): Handler {
  const holder: { handler?: Handler } = {};
  const server = {
    registerTool(_name: string, _config: unknown, handler: Handler) {
      holder.handler = handler;
    },
  };
  registerJiraBatchTransitionIssues(server as never, makeContext(config));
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

const transitionsDone = {
  transitions: [{ id: "31", name: "Done", to: { id: "10001", name: "Done" } }],
};

describe("jira_batch_transition_issues — tools/list schema", () => {
  it("registers 37 tools and exposes the batch transition schema", () => {
    const { configs } = captureRegistry(makeContext(serverConfig));
    expect(Object.keys(configs)).toHaveLength(37);

    const config = configs.jira_batch_transition_issues;
    expect(config).toBeDefined();
    expect(config?.description).toContain("WRITE");
    expect(config?.description).toContain("jira_list_transitions");

    const keys = config?.inputSchema?.issueKeys;
    expect(keys?.safeParse(["ABC-1"]).success).toBe(true);
    expect(keys?.safeParse(Array.from({ length: 50 }, (_, i) => `ABC-${i + 1}`)).success).toBe(
      true,
    );
    expect(keys?.safeParse([]).success).toBe(false);
    expect(
      keys?.safeParse(Array.from({ length: 51 }, (_, i) => `ABC-${i + 1}`)).success,
    ).toBe(false);
    expect(keys?.safeParse(["ABC-1", ""]).success).toBe(false);
    expect(keys?.safeParse(undefined).success).toBe(false);

    expect(config?.inputSchema?.toStatus?.safeParse("Done").success).toBe(true);
    expect(config?.inputSchema?.toStatus?.safeParse(undefined).success).toBe(true);
    expect(config?.inputSchema?.transitionId?.safeParse("31").success).toBe(true);
    expect(config?.inputSchema?.transitionId?.safeParse(31).success).toBe(true);
    expect(config?.inputSchema?.transitionId?.safeParse(0).success).toBe(false);
    expect(config?.inputSchema?.comment?.safeParse("done").success).toBe(true);
    expect(config?.inputSchema?.fields?.safeParse({ summary: "x" }).success).toBe(true);
  });
});

describe("jira_batch_transition_issues — per-issue results", () => {
  it("transitions 3 issues in order and returns status + verified for each", async () => {
    for (let i = 0; i < 3; i += 1) {
      fetchMock
        .mockResolvedValueOnce(jsonBody(200, transitionsDone))
        .mockResolvedValueOnce(empty(204))
        .mockResolvedValueOnce(jsonBody(200, { fields: { status: { name: "Done" } } }));
    }
    const handler = captureHandler(serverConfig);
    const res = await handler({
      issueKeys: ["ABC-1", "ABC-2", "ABC-3"],
      toStatus: "done",
    });
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toEqual({
      total: 3,
      succeeded: 3,
      failed: 0,
      results: [
        {
          issueKey: "ABC-1",
          ok: true,
          status: "Done",
          verified: [{ key: "status", requested: "Done", applied: true }],
        },
        {
          issueKey: "ABC-2",
          ok: true,
          status: "Done",
          verified: [{ key: "status", requested: "Done", applied: true }],
        },
        {
          issueKey: "ABC-3",
          ok: true,
          status: "Done",
          verified: [{ key: "status", requested: "Done", applied: true }],
        },
      ],
    });

    expect(fetchMock).toHaveBeenCalledTimes(9);
    const posts = fetchMock.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === "POST",
    );
    expect(posts).toHaveLength(3);
    posts.forEach(([url, init], index) => {
      expect(String(url)).toContain(
        `https://jira.example.com/rest/api/2/issue/ABC-${index + 1}/transitions`,
      );
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({
        transition: { id: "31" },
      });
    });
  });

  it("keeps going after a JIRA_404 and reports the failure structurally", async () => {
    fetchMock
      .mockResolvedValueOnce(empty(204)) // ABC-1 POST
      .mockResolvedValueOnce(jsonBody(404, { errorMessages: ["Issue does not exist"] })) // ABC-2 POST
      .mockResolvedValueOnce(empty(204)); // ABC-3 POST
    const handler = captureHandler(serverConfig);
    const res = await handler({
      issueKeys: ["ABC-1", "ABC-2", "ABC-3"],
      transitionId: "31",
    });
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const body = textOf(res) as {
      total: number;
      succeeded: number;
      failed: number;
      results: Array<{
        issueKey: string;
        ok: boolean;
        status?: string | null;
        verified?: unknown[];
        error?: { code: string; message: string; details?: Record<string, unknown> };
      }>;
    };
    expect(body.total).toBe(3);
    expect(body.succeeded).toBe(2);
    expect(body.failed).toBe(1);
    expect(body.results.map((r) => r.issueKey)).toEqual(["ABC-1", "ABC-2", "ABC-3"]);
    expect(body.results[0]).toEqual({
      issueKey: "ABC-1",
      ok: true,
      status: null,
      verified: [],
    });
    expect(body.results[1]?.ok).toBe(false);
    expect(body.results[1]?.error?.code).toBe("JIRA_404");
    expect(body.results[1]?.error?.message).toContain("does not exist");
    expect(body.results[1]?.error?.details?.jiraErrors).toEqual(
      expect.objectContaining({ errorMessages: ["Issue does not exist"] }),
    );
    expect(body.results[2]).toEqual({
      issueKey: "ABC-3",
      ok: true,
      status: null,
      verified: [],
    });
  });

  it("reports a JIRA_400 per issue without stopping the rest", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(400, { errorMessages: ["Bad transition"] }))
      .mockResolvedValueOnce(empty(204));
    const handler = captureHandler(serverConfig);
    const res = await handler({
      issueKeys: ["ABC-1", "ABC-2"],
      transitionId: 31,
    });
    expect(res.isError).toBeUndefined();
    const body = textOf(res) as {
      succeeded: number;
      failed: number;
      results: Array<{ ok: boolean; error?: { code: string } }>;
    };
    expect(body.succeeded).toBe(1);
    expect(body.failed).toBe(1);
    expect(body.results[0]?.error?.code).toBe("JIRA_400");
    expect(body.results[1]?.ok).toBe(true);
  });
});

describe("jira_batch_transition_issues — dedupe and validation", () => {
  it("removes duplicate issue keys while preserving order", async () => {
    fetchMock.mockResolvedValueOnce(empty(204)).mockResolvedValueOnce(empty(204));
    const handler = captureHandler(serverConfig);
    const res = await handler({
      issueKeys: ["ABC-1", "ABC-1", "ABC-2", "ABC-1"],
      transitionId: "31",
    });
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body = textOf(res) as {
      total: number;
      succeeded: number;
      failed: number;
      results: Array<{ issueKey: string }>;
    };
    expect(body.total).toBe(2);
    expect(body.succeeded).toBe(2);
    expect(body.failed).toBe(0);
    expect(body.results.map((r) => r.issueKey)).toEqual(["ABC-1", "ABC-2"]);
  });

  it("rejects an empty array with INVALID_ARGUMENT", async () => {
    const handler = captureHandler(serverConfig);
    const res = await handler({ issueKeys: [], transitionId: "31" });
    expect(res.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const body = textOf(res) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_ARGUMENT");
  });

  it("rejects 51 issue keys with INVALID_ARGUMENT", async () => {
    const handler = captureHandler(serverConfig);
    const res = await handler({
      issueKeys: Array.from({ length: 51 }, (_, i) => `ABC-${i + 1}`),
      transitionId: "31",
    });
    expect(res.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const body = textOf(res) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_ARGUMENT");
  });

  it("rejects a call without toStatus or transitionId", async () => {
    const handler = captureHandler(serverConfig);
    const res = await handler({ issueKeys: ["ABC-1"] });
    expect(res.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const body = textOf(res) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_ARGUMENT");
  });
});

describe("jira_batch_transition_issues — resolution, comment and fields", () => {
  it("fails an ambiguous toStatus for that issue only, with the candidate list", async () => {
    const ambiguous = {
      transitions: [
        { id: "31", name: "Done", to: { id: "10001", name: "Done" } },
        { id: "41", name: "Set Done", to: { id: "10001", name: "Done" } },
      ],
    };
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, ambiguous)) // ABC-1 GET transitions -> ambiguous
      .mockResolvedValueOnce(jsonBody(200, transitionsDone)) // ABC-2 GET transitions
      .mockResolvedValueOnce(empty(204)) // ABC-2 POST
      .mockResolvedValueOnce(jsonBody(200, { fields: { status: { name: "Done" } } })); // ABC-2 verify
    const handler = captureHandler(serverConfig);
    const res = await handler({
      issueKeys: ["ABC-1", "ABC-2"],
      toStatus: "done",
    });
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const body = textOf(res) as {
      total: number;
      succeeded: number;
      failed: number;
      results: Array<{
        issueKey: string;
        ok: boolean;
        status?: string | null;
        verified?: unknown[];
        error?: { code: string; message: string; details?: Record<string, unknown> };
      }>;
    };
    expect(body.total).toBe(2);
    expect(body.succeeded).toBe(1);
    expect(body.failed).toBe(1);

    const first = body.results[0]!;
    expect(first.issueKey).toBe("ABC-1");
    expect(first.ok).toBe(false);
    expect(first.error?.code).toBe("AMBIGUOUS_TRANSITION");
    expect(first.error?.message).toContain("Multiple transitions match 'done'");
    expect(first.error?.message).toContain("[31 'Done']");
    expect(first.error?.message).toContain("[41 'Set Done']");
    expect(String(first.error?.details?.hint)).toContain("transitionId");

    expect(body.results[1]).toEqual({
      issueKey: "ABC-2",
      ok: true,
      status: "Done",
      verified: [{ key: "status", requested: "Done", applied: true }],
    });
  });

  it("sends comment and fields to every issue and returns the verified block", async () => {
    fetchMock
      .mockResolvedValueOnce(empty(204))
      .mockResolvedValueOnce(
        jsonBody(200, { fields: { timetracking: { originalEstimate: "3d" } } }),
      )
      .mockResolvedValueOnce(empty(204))
      .mockResolvedValueOnce(
        jsonBody(200, { fields: { timetracking: { originalEstimate: "3d" } } }),
      );
    const handler = captureHandler(serverConfig);
    const res = await handler({
      issueKeys: ["ABC-1", "ABC-2"],
      transitionId: "21",
      comment: "Batch done",
      fields: { timetracking: { originalEstimate: "3d" } },
    });
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const postCalls = fetchMock.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === "POST",
    );
    expect(postCalls).toHaveLength(2);
    postCalls.forEach(([url, init], index) => {
      expect(String(url)).toBe(
        `https://jira.example.com/rest/api/2/issue/ABC-${index + 1}/transitions`,
      );
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({
        transition: { id: "21" },
        update: { comment: [{ add: { body: "Batch done" } }] },
        fields: { timetracking: { originalEstimate: "3d" } },
      });
    });

    const verifyCalls = fetchMock.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method !== "POST",
    );
    expect(verifyCalls).toHaveLength(2);
    verifyCalls.forEach(([url]) => {
      expect(String(url)).toContain("?fields=timetracking");
    });

    expect(textOf(res)).toEqual({
      total: 2,
      succeeded: 2,
      failed: 0,
      results: [
        {
          issueKey: "ABC-1",
          ok: true,
          status: null,
          verified: [
            {
              key: "timetracking",
              requested: { originalEstimate: "3d" },
              applied: true,
            },
          ],
        },
        {
          issueKey: "ABC-2",
          ok: true,
          status: null,
          verified: [
            {
              key: "timetracking",
              requested: { originalEstimate: "3d" },
              applied: true,
            },
          ],
        },
      ],
    });
  });

  it("uses the Cloud api/3 path with ADF comments", async () => {
    fetchMock.mockResolvedValueOnce(empty(204));
    const handler = captureHandler(cloudConfig);
    const res = await handler({
      issueKeys: ["CI-1"],
      transitionId: "21",
      comment: "Done",
    });
    expect(res.isError).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(
      "https://example.atlassian.net/rest/api/3/issue/CI-1/transitions",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      transition: { id: "21" },
      update: {
        comment: [
          {
            add: {
              body: {
                type: "doc",
                version: 1,
                content: [
                  { type: "paragraph", content: [{ type: "text", text: "Done" }] },
                ],
              },
            },
          },
        ],
      },
    });
  });

  it("compacts verified details when the response would exceed 24 KiB", async () => {
    const huge = "x".repeat(30_000);
    fetchMock
      .mockResolvedValueOnce(empty(204))
      .mockResolvedValueOnce(jsonBody(200, { fields: { big: huge } }));
    const handler = captureHandler(serverConfig);
    const res = await handler({
      issueKeys: ["ABC-1"],
      transitionId: "21",
      fields: { big: huge },
    });
    expect(res.isError).toBeUndefined();
    const text = res.content[0].text;
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(24 * 1024);
    const body = JSON.parse(text) as {
      total: number;
      succeeded: number;
      failed: number;
      results: Array<{
        issueKey: string;
        ok: boolean;
        verified?: Array<Record<string, unknown>>;
      }>;
    };
    expect(body.total).toBe(1);
    expect(body.succeeded).toBe(1);
    expect(body.failed).toBe(0);
    expect(body.results[0]).toEqual({
      issueKey: "ABC-1",
      ok: true,
      status: null,
      verified: [{ key: "big", applied: true }],
    });
  });
});
