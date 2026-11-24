import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import {
  projectLinkCard,
  registerJiraListIssueLinks,
  registerJiraRemoveIssueLink,
} from "./jiraIssueLinkTools.js";
import {
  registerJiraDeleteAttachment,
  registerJiraDeleteComment,
  registerJiraDeleteWorklog,
} from "./jiraDeleteTools.js";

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

function captureHandlers(
  ctx: ToolContext,
  registers: Array<(server: never, ctx: ToolContext) => void>,
) {
  const handlers: Record<string, (args: Record<string, unknown>) => Promise<ToolResult>> = {};
  const server = {
    registerTool(name: string, _config: unknown, h: (args: Record<string, unknown>) => Promise<ToolResult>) {
      handlers[name] = h;
    },
  };
  for (const register of registers) register(server as never, ctx);
  return handlers;
}

describe("projectLinkCard", () => {
  it("projects inward and outward entries from this issue's perspective", () => {
    expect(
      projectLinkCard({
        id: "10020",
        type: { id: "10000", name: "Blocks" },
        outwardIssue: { key: "OCT-99", fields: { summary: "Blocking task" } },
      }),
    ).toEqual({
      id: "10020",
      type: "Blocks",
      direction: "outward",
      otherIssueKey: "OCT-99",
      otherSummary: "Blocking task",
    });
    expect(
      projectLinkCard({
        id: "10021",
        type: { id: "10001", name: "Relates" },
        inwardIssue: { key: "OCT-10", fields: { summary: "Related" } },
      }),
    ).toEqual({
      id: "10021",
      type: "Relates",
      direction: "inward",
      otherIssueKey: "OCT-10",
      otherSummary: "Related",
    });
  });
});

describe("issue link + delete tools (mocked HTTP)", () => {
  it("jira_list_issue_links returns compact cards from one GET", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        fields: {
          issuelinks: [
            {
              id: "10020",
              type: { name: "Blocks" },
              outwardIssue: { key: "OCT-99", fields: { summary: "Blocking task", status: {} } },
            },
          ],
        },
      }),
    );
    const handlers = captureHandlers(makeContext(), [registerJiraListIssueLinks]);
    const res = await handlers.jira_list_issue_links({ issueKey: "OCT-1356" });
    const body = JSON.parse(res.content[0].text) as { links: unknown[]; count: number };
    expect(body.count).toBe(1);
    expect(body.links).toEqual([
      {
        id: "10020",
        type: "Blocks",
        direction: "outward",
        otherIssueKey: "OCT-99",
        otherSummary: "Blocking task",
      },
    ]);
    const [url] = fetchMock.mock.calls[0] as [URL];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issue/OCT-1356?fields=issuelinks");
  });

  it("jira_remove_issue_link DELETEs /issueLink/{id} and confirms", async () => {
    fetchMock.mockResolvedValueOnce(empty(204));
    const handlers = captureHandlers(makeContext(), [registerJiraRemoveIssueLink]);
    const res = await handlers.jira_remove_issue_link({ linkId: "10020" });
    const body = JSON.parse(res.content[0].text) as { linkId: string; deleted: boolean };
    expect(body).toEqual({ linkId: "10020", deleted: true, note: expect.any(String) });
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(init.method).toBe("DELETE");
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issueLink/10020");
  });

  it("jira_delete_worklog DELETEs the worklog endpoint", async () => {
    fetchMock.mockResolvedValueOnce(empty(204));
    const handlers = captureHandlers(makeContext(), [registerJiraDeleteWorklog]);
    const res = await handlers.jira_delete_worklog({ issueKey: "OCT-1", worklogId: "30001" });
    const body = JSON.parse(res.content[0].text) as { deleted: boolean };
    expect(body.deleted).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(init.method).toBe("DELETE");
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issue/OCT-1/worklog/30001");
  });

  it("jira_delete_comment DELETEs the comment endpoint", async () => {
    fetchMock.mockResolvedValueOnce(empty(204));
    const handlers = captureHandlers(makeContext(), [registerJiraDeleteComment]);
    const res = await handlers.jira_delete_comment({ issueKey: "OCT-1", commentId: "40100" });
    expect((JSON.parse(res.content[0].text) as { deleted: boolean }).deleted).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(init.method).toBe("DELETE");
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issue/OCT-1/comment/40100");
  });

  it("jira_delete_attachment DELETEs /attachment/{id}", async () => {
    fetchMock.mockResolvedValueOnce(empty(204));
    const handlers = captureHandlers(makeContext(), [registerJiraDeleteAttachment]);
    const res = await handlers.jira_delete_attachment({ attachmentId: "50200" });
    expect((JSON.parse(res.content[0].text) as { deleted: boolean }).deleted).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(init.method).toBe("DELETE");
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/attachment/50200");
  });

  it("delete tools surface Jira's structured 404 when the id does not exist", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(404, { errorMessages: ["Worklog with id '999' does not exist"] }));
    const handlers = captureHandlers(makeContext(), [registerJiraDeleteWorklog]);
    const res = await handlers.jira_delete_worklog({ issueKey: "OCT-1", worklogId: "999" });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("JIRA_404");
    expect(body.error.message).toContain("does not exist");
  });
});
