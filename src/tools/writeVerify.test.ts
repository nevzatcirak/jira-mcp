import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerJiraUpdateIssue } from "./jiraUpdateIssue.js";
import { registerJiraTransitionIssue } from "./jiraTransitionIssue.js";
import { assertFieldsPayloadSize } from "./writeVerify.js";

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

const serverConfig: JiraConfig = {
  baseUrl: "https://jira.example.com",
  apiToken: "test-token",
  email: null,
  instanceType: "server",
  providersConfigPath: null,
};

function makeContext(): ToolContext {
  const profile = new InstanceProfile({ ...serverConfig });
  return {
    config: serverConfig,
    profile,
    client: new RestClient({ ...serverConfig }, profile),
    agile: undefined as never,
  };
}

type ToolResult = { content: [{ text: string }]; isError?: boolean };

function captureHandlers(ctx: ToolContext, register: (server: never, ctx: ToolContext) => void) {
  const handlers: Record<string, (args: never) => Promise<unknown>> = {};
  const server = {
    registerTool(name: string, _config: unknown, handler: (args: never) => Promise<unknown>) {
      handlers[name] = handler;
    },
  };
  register(server as never, ctx);
  return handlers as Record<string, (args: Record<string, unknown>) => Promise<ToolResult>>;
}

const textOf = (res: { content: [{ text: string }] }): unknown => JSON.parse(res.content[0].text);

describe("write-verify: jira_update_issue", () => {
  it("reports applied=true for every field Jira actually applied", async () => {
    // 1) PUT returns 204; 2) verification GET shows the new values.
    fetchMock
      .mockResolvedValueOnce(empty(204))
      .mockResolvedValueOnce(
        jsonBody(200, {
          fields: { summary: "New title", labels: ["a", "b"], duedate: "2026-12-01" },
        }),
      );
    const handlers = captureHandlers(makeContext(), registerJiraUpdateIssue);
    const res = await handlers.jira_update_issue({
      issueKey: "OCT-1",
      summary: "New title",
      labels: ["a", "b"],
      duedate: "2026-12-01",
    });
    const body = textOf(res) as { verified: { key: string; applied: boolean }[] };
    expect(body.verified).toEqual([
      { key: "summary", requested: "New title", applied: true },
      { key: "labels", requested: ["a", "b"], applied: true },
      { key: "duedate", requested: "2026-12-01", applied: true },
    ]);
    // Exactly one verification GET, with only the written fields.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [getUrl, getInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(getInit.method ?? "GET").toBe("GET");
    expect(String(getUrl)).toBe("https://jira.example.com/rest/api/2/issue/OCT-1?fields=summary%2Clabels%2Cduedate");
  });

  it("reports applied=false when Jira answers 2xx but silently drops a field (parent)", async () => {
    fetchMock
      .mockResolvedValueOnce(empty(204)) // PUT accepted...
      .mockResolvedValueOnce(jsonBody(200, { fields: { parent: null } })); // ...but parent stayed null
    const handlers = captureHandlers(makeContext(), registerJiraUpdateIssue);
    const res = await handlers.jira_update_issue({ issueKey: "OCT-1", parentKey: "OCT-99" });
    const body = textOf(res) as {
      verified: { key: string; applied: boolean; requested: unknown; note?: string }[];
    };
    expect(body.verified).toHaveLength(1);
    expect(body.verified[0]?.applied).toBe(false);
    expect(body.verified[0]?.requested).toBe("OCT-99"); // compact parent card
    expect(body.verified[0]?.note).toContain("parent is null");
    expect(res.isError).toBeUndefined(); // the write itself succeeded
  });

  it("reports timetracking as applied only when the estimate stuck", async () => {
    fetchMock
      .mockResolvedValueOnce(empty(204))
      .mockResolvedValueOnce(
        jsonBody(200, { fields: { timetracking: { originalEstimate: "3d", remainingEstimate: "1d" } } }),
      );
    const handlers = captureHandlers(makeContext(), registerJiraUpdateIssue);
    const res = await handlers.jira_update_issue({ issueKey: "OCT-1", originalEstimate: "3d" });
    const body = textOf(res) as { verified: { key: string; applied: boolean; requested: unknown }[] };
    // Only the estimate that was sent is checked (partial semantics).
    expect(body.verified[0]).toEqual({
      key: "timetracking",
      requested: { originalEstimate: "3d" },
      applied: true,
    });
  });

  it("reports verificationError when the verification GET itself fails", async () => {
    fetchMock
      .mockResolvedValueOnce(empty(204))
      .mockResolvedValueOnce(jsonBody(500, { errorMessages: ["boom"] }));
    const handlers = captureHandlers(makeContext(), registerJiraUpdateIssue);
    const res = await handlers.jira_update_issue({ issueKey: "OCT-1", summary: "x" });
    const body = textOf(res) as { verificationError?: string };
    expect(body.verificationError).toContain("verification GET failed");
  });
});

describe("write-verify: jira_transition_issue", () => {
  const transitionsPayload = {
    transitions: [
      { id: "21", name: "Active", to: { id: "3", name: "Active" } },
    ],
  };

  it("sends fields in the transition payload and verifies status + fields with one GET", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, transitionsPayload)) // GET transitions
      .mockResolvedValueOnce(empty(204)) // POST transition
      .mockResolvedValueOnce(
        jsonBody(200, { fields: { status: { name: "Active" }, timetracking: { originalEstimate: "3d" } } }),
      );
    const handlers = captureHandlers(makeContext(), registerJiraTransitionIssue);
    const res = await handlers.jira_transition_issue({
      issueKey: "OCT-1",
      toStatus: "Active",
      fields: { timetracking: { originalEstimate: "3d" } },
    });
    const body = textOf(res) as { verified: { key: string; applied: boolean }[] };
    expect(body.verified).toEqual([
      { key: "status", requested: "Active", applied: true },
      { key: "timetracking", requested: { originalEstimate: "3d" }, applied: true },
    ]);
    const [, postInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(JSON.parse(String(postInit.body))).toEqual({
      transition: { id: "21" },
      fields: { timetracking: { originalEstimate: "3d" } },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3); // transitions + POST + one verify GET
  });

  it("reports applied=false when the transitioned field was silently dropped", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, transitionsPayload))
      .mockResolvedValueOnce(empty(204)) // POST accepted...
      .mockResolvedValueOnce(
        jsonBody(200, { fields: { status: { name: "Active" }, timetracking: { originalEstimate: "0m" } } }),
      ); // ...but the estimate did not stick
    const handlers = captureHandlers(makeContext(), registerJiraTransitionIssue);
    const res = await handlers.jira_transition_issue({
      issueKey: "OCT-1",
      toStatus: "Active",
      fields: { timetracking: { originalEstimate: "3d" } },
    });
    const body = textOf(res) as { verified: { key: string; applied: boolean; note?: string }[] };
    const tt = body.verified.find((v) => v.key === "timetracking");
    expect(tt?.applied).toBe(false);
    expect(tt?.note).toContain("not applied");
  });
});

describe("assertFieldsPayloadSize", () => {
  it("accepts a normal transition fields object", () => {
    expect(() => assertFieldsPayloadSize({ timetracking: { originalEstimate: "3d" } })).not.toThrow();
  });

  it("rejects non-object payloads", () => {
    expect(() => assertFieldsPayloadSize([1, 2])).toThrow(/JSON object/);
    expect(() => assertFieldsPayloadSize(null)).toThrow(/JSON object/);
  });

  it("rejects payloads deeper than the depth limit", () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 10; i += 1) deep = { nested: deep };
    expect(() => assertFieldsPayloadSize(deep)).toThrow(/nested deeper/);
  });

  it("rejects oversized payloads", () => {
    const big = { pad: "x".repeat(40_000) };
    expect(() => assertFieldsPayloadSize(big)).toThrow(/characters \(max/);
  });
});
