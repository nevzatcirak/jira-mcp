import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import {
  isWatching,
  projectWatcherCard,
  registerJiraAddWatcher,
  registerJiraListWatchers,
  registerJiraRemoveWatcher,
  watcherRef,
} from "./jiraWatchers.js";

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

const cloudConfig: JiraConfig = {
  ...serverConfig,
  email: "jane@example.com",
  instanceType: "cloud",
};

function makeContext(config: JiraConfig = serverConfig): ToolContext {
  const profile = new InstanceProfile({ ...config });
  return {
    config,
    profile,
    client: new RestClient({ ...config }, profile),
    agile: undefined as never,
  };
}

/** Register the three watcher tools on a stub server and return their handlers. */
function captureHandlers(ctx: ToolContext) {
  const handlers: Record<string, (args: never) => Promise<unknown>> = {};
  const server = {
    registerTool(name: string, _config: unknown, handler: (args: never) => Promise<unknown>) {
      handlers[name] = handler;
    },
  };
  registerJiraListWatchers(server as never, ctx);
  registerJiraAddWatcher(server as never, ctx);
  registerJiraRemoveWatcher(server as never, ctx);
  return handlers as Record<
    "jira_list_watchers" | "jira_add_watcher" | "jira_remove_watcher",
    (args: { issueKey: string; username?: string }) => Promise<{ content: [{ text: string }]; isError?: boolean }>
  >;
}

const textOf = (res: { content: [{ text: string }] }): unknown => JSON.parse(res.content[0].text);

describe("projectWatcherCard", () => {
  it("keeps name/displayName/active and drops avatarUrls etc.", () => {
    expect(
      projectWatcherCard({
        name: "jdoe",
        displayName: "Jane Doe",
        active: true,
        accountId: "557058:abc",
        avatarUrls: { "48x48": "https://example.com/a.png" },
        self: "https://example.com/user/jdoe",
        timeZone: "Europe/Istanbul",
      }),
    ).toEqual({ name: "jdoe", displayName: "Jane Doe", active: true });
  });

  it("normalizes empty Cloud name to null and defaults active to false", () => {
    expect(projectWatcherCard({ name: "", displayName: "X Y", active: false })).toEqual({
      name: null,
      displayName: "X Y",
      active: false,
    });
  });
});

describe("watcherRef", () => {
  it("sends ?username= on Server/DC", async () => {
    const ctx = makeContext(serverConfig);
    const ref = await watcherRef(ctx, "jdoe");
    expect(ref.query).toEqual({ username: "jdoe" });
    expect(ref.identity).toBe("jdoe");
  });

  it("resolves a display name to accountId on Cloud (via user search)", async () => {
    // JIRA_INSTANCE_TYPE=cloud short-circuits deployment detection — no serverInfo call.
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, [{ name: "jdoe", accountId: "557058:abcdef0123456789abcdef12", displayName: "Jane Doe", active: true }]),
    );
    const ctx = makeContext(cloudConfig);
    const ref = await watcherRef(ctx, "Jane Doe");
    expect(ref.query).toEqual({ accountId: "557058:abcdef0123456789abcdef12" });
  });
});

describe("isWatching", () => {
  const watchers = [
    { name: "jdoe", displayName: "Jane Doe", active: true },
    { name: "asmith", displayName: "Alice Smith", active: true },
  ];

  it("matches by name or displayName, case-insensitively", () => {
    expect(isWatching(watchers, "jdoe")).toBe(true);
    expect(isWatching(watchers, "JANE DOE")).toBe(true);
    expect(isWatching(watchers, "nobody")).toBe(false);
    expect(isWatching(undefined, "jdoe")).toBe(false);
  });
});

describe("watcher tool handlers (mocked HTTP)", () => {
  it("jira_list_watchers returns compact {watchCount, watchers}", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        self: "https://jira.example.com/rest/api/2/issue/OCT-1/watchers",
        isWatching: false,
        watchCount: 2,
        watchers: [
          { name: "jdoe", displayName: "Jane Doe", active: true, avatarUrls: { "48x48": "x" } },
          { name: "asmith", displayName: "Alice Smith", active: false },
        ],
      }),
    );
    const handlers = captureHandlers(makeContext());
    const res = await handlers.jira_list_watchers({ issueKey: "OCT-1" });
    expect(textOf(res)).toEqual({
      watchCount: 2,
      watchers: [
        { name: "jdoe", displayName: "Jane Doe", active: true },
        { name: "asmith", displayName: "Alice Smith", active: false },
      ],
    });
    const [url] = fetchMock.mock.calls[0] as [URL];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issue/OCT-1/watchers");
  });

  it("jira_add_watcher on Server posts the username as a JSON string body and reads back the new watchCount", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, { watchCount: 1, watchers: [{ name: "other", displayName: "Other", active: true }] }))
      .mockResolvedValueOnce(empty(204))
      .mockResolvedValueOnce(jsonBody(200, { watchCount: 2, watchers: [{ name: "other", displayName: "O" }, { name: "jdoe", displayName: "J" }] }));
    const handlers = captureHandlers(makeContext());
    const res = await handlers.jira_add_watcher({ issueKey: "OCT-1", username: "jdoe" });
    expect(textOf(res)).toEqual({ key: "OCT-1", watcher: "jdoe", added: true, watchCount: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [, postInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(postInit.method).toBe("POST");
    // Jira Server expects the username as a JSON string body ("jdoe").
    expect(postInit.body).toBe('"jdoe"');
    const [postUrl] = fetchMock.mock.calls[1] as [URL];
    expect(String(postUrl)).toBe("https://jira.example.com/rest/api/2/issue/OCT-1/watchers");
  });

  it("jira_add_watcher reports alreadyWatching and skips the POST", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, { watchCount: 1, watchers: [{ name: "jdoe", displayName: "Jane Doe", active: true }] }),
    );
    const handlers = captureHandlers(makeContext());
    const res = await handlers.jira_add_watcher({ issueKey: "OCT-1", username: "jdoe" });
    expect(textOf(res)).toEqual({ key: "OCT-1", watcher: "jdoe", alreadyWatching: true, watchCount: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the GET — no POST issued
  });

  it("surfaces Jira's 400 errorMessages verbatim when the user does not exist", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, { watchCount: 0, watchers: [] }))
      .mockResolvedValueOnce(
        jsonBody(400, {
          errorMessages: ["The user named 'ghost' does not exist"],
          errors: {},
        }),
      );
    const handlers = captureHandlers(makeContext());
    const res = await handlers.jira_add_watcher({ issueKey: "OCT-1", username: "ghost" });
    expect(res.isError).toBe(true);
    const body = textOf(res) as { error: { code: string; message: string; jiraErrors?: { errorMessages?: string[] } } };
    expect(body.error.code).toBe("JIRA_400");
    expect(body.error.jiraErrors?.errorMessages).toEqual(["The user named 'ghost' does not exist"]);
    expect(body.error.message).toContain("The user named 'ghost' does not exist");
  });

  it("jira_remove_watcher deletes ?username= and reads back the new watchCount", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, { watchCount: 2, watchers: [{ name: "other", displayName: "O" }, { name: "jdoe", displayName: "J" }] }))
      .mockResolvedValueOnce(empty(204))
      .mockResolvedValueOnce(jsonBody(200, { watchCount: 1, watchers: [{ name: "other", displayName: "O" }] }));
    const handlers = captureHandlers(makeContext());
    const res = await handlers.jira_remove_watcher({ issueKey: "OCT-1", username: "jdoe" });
    expect(textOf(res)).toEqual({ key: "OCT-1", watcher: "jdoe", removed: true, watchCount: 1 });
    const [, deleteInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(deleteInit.method).toBe("DELETE");
    const [deleteUrl] = fetchMock.mock.calls[1] as [URL];
    expect(String(deleteUrl)).toBe("https://jira.example.com/rest/api/2/issue/OCT-1/watchers?username=jdoe");
  });

  it("jira_remove_watcher reports notWatching and skips the DELETE", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(200, { watchCount: 0, watchers: [] }));
    const handlers = captureHandlers(makeContext());
    const res = await handlers.jira_remove_watcher({ issueKey: "OCT-1", username: "jdoe" });
    expect(textOf(res)).toEqual({ key: "OCT-1", watcher: "jdoe", notWatching: true, watchCount: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("jira_add_watcher on Cloud sends the accountId as a plain JSON string body", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonBody(200, [{ name: "jdoe", accountId: "557058:abcdef0123456789abcdef12", displayName: "Jane Doe", active: true }]),
      ) // user search (no detection call: instanceType=cloud is explicit)
      .mockResolvedValueOnce(jsonBody(200, { watchCount: 0, watchers: [] })) // pre-read
      .mockResolvedValueOnce(empty(204)) // POST
      .mockResolvedValueOnce(jsonBody(200, { watchCount: 1, watchers: [{ name: "jdoe", accountId: "557058:abcdef0123456789abcdef12" }] }));
    const handlers = captureHandlers(makeContext(cloudConfig));
    const res = await handlers.jira_add_watcher({ issueKey: "OCT-1", username: "Jane Doe" });
    expect(textOf(res)).toEqual({ key: "OCT-1", watcher: "Jane Doe", added: true, watchCount: 1 });
    const [postUrl, postInit] = fetchMock.mock.calls[2] as [URL, RequestInit];
    expect(String(postUrl)).toBe("https://jira.example.com/rest/api/2/issue/OCT-1/watchers");
    // Jira Cloud v2/v3 watcher POST expects a bare JSON string, not {accountId}.
    expect(postInit.body).toBe('"557058:abcdef0123456789abcdef12"');
    expect(JSON.parse(String(postInit.body))).toBe("557058:abcdef0123456789abcdef12");
  });
});
