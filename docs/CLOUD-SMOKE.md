# Jira Cloud read-only smoke test

`scripts/cloud-smoke.mjs` (`npm run smoke:cloud`) is a maintainer tool that starts the
real MCP server (`node dist/index.js`) over stdio and calls the read-only Jira Cloud code
paths on a live Cloud site. It never calls a write tool and never sends a non-GET Jira
request. It is **not** part of the published npm package (`files` only ships `dist`,
`README.md`, `LICENSE`).

## What it checks

| Step | Tool call | What it verifies |
|---|---|---|
| 0 | `tools/list` | Server starts; exactly 39 tools; required read-only tool names exist |
| 1a | `jira_get_server_info` | Deployment is `cloud` (otherwise the run skips with exit 0) |
| 1b | `jira_get_myself` | Cloud Basic auth works |
| 2 | `jira_list_projects` (max 2) + `query` filter | v3 project search path |
| 3 | `jira_get_project_meta` (first project) | Cloud v3 `fields`-array handling (no 404 fallback needed) |
| 4 | `jira_search_issues` (max 2) | `POST /rest/api/3/search/jql` token pagination (`isLast`, `hasMore`, `nextPageToken`); second page fetched when `hasMore=true`; no silent page loss |
| 5 | `jira_get_issue` | Description + comments/worklogs read; searches up to 3 sampled issues for ADF content (Cloud v3), SKIP if no sample has description/comments/worklogs |
| 6a | `jira_list_boards` (max 2) | Agile board discovery; SKIP if no board |
| 6b | `jira_get_board_issues` | Enhanced `/rest/software/1.0` board issue list + token metadata |
| 6c | `jira_get_board_backlog` | Enhanced `/rest/software/1.0` backlog + token metadata; SKIP for Kanban (`BACKLOG_NOT_AVAILABLE`) |
| 7a | `jira_list_sprints` (`state=active,future`, max 2) | Sprint discovery; SKIP if no active/future sprint |
| 7b | `jira_get_sprint_issues` | Enhanced `/rest/software/1.0` sprint issue list + token metadata |
| 8 | `jira_list_transitions` | Read-only GET; every transition exposes `requiredFields` |
| 9a | `jira_list_issue_links` | Link read path returns `links` array |
| 9b | `jira_list_watchers` | Watcher read path returns `watchCount` + `watchers` array |
| 9c | `jira_list_remote_links` | Remote-link read path (Cloud `api/3`) returns `count` + `links` array; SKIP if no issue |
| 9d | `jira_list_saved_filters` (max 5) | Favourite saved filters read path (Cloud `api/3` / Server `api/2`) returns `count` + `filters` array; SKIP when there are no favourite filters or the response shape is unexpected |

## Creating a Jira Cloud trial

1. Sign up for an Atlassian Cloud free/trial site at <https://www.atlassian.com/try/cloud>.
   Note your site URL: `https://<your-site>.atlassian.net`.
2. Create a project (or use a sample project) with a few issues. For full coverage:
   - use a Scrum board with at least one active or future sprint and a backlog;
   - have at least one issue with a description and/or comments/worklogs (so step 5 finds
     ADF content instead of SKIP);
   - ensure at least one transition has required fields if you want step 8 to report them.
3. Create an API token at <https://id.atlassian.com/manage-profile/security/api-tokens>.
   A browsing/read-level user is enough — the harness performs no writes.
4. Build the server locally: `npm ci && npm run build` (or `npm test`, whose `pretest`
   runs the build). Then `dist/index.js` exists for the harness to spawn.

## Environment variables (verified against `src/config.ts`)

| Variable | Required | Meaning |
|---|---|---|
| `JIRA_BASE_URL` | yes | Cloud site base URL, e.g. `https://your-site.atlassian.net` |
| `JIRA_API_TOKEN` | yes | Cloud API token; sent as Basic auth with the email |
| `JIRA_EMAIL` | yes | Atlassian account email paired with the API token |
| `JIRA_INSTANCE_TYPE` | optional | `auto` (default) or `cloud`; `server` makes the harness skip |

The MCP server has no `.env` loader, so export these in the shell before running. The
token and email are never printed; error details are redacted.

If `JIRA_BASE_URL`, `JIRA_API_TOKEN`, or `JIRA_EMAIL` is missing, the harness prints
`SKIPPED: missing required env var(s): ...` and exits **0**. If the target is Server/DC
(inferred from `serverInfo` or explicit `JIRA_INSTANCE_TYPE=server`), it prints
`SKIPPED: ... Cloud-only` and exits **0**.

## Running

Bash / Git Bash / WSL:

```bash
export JIRA_BASE_URL="https://your-site.atlassian.net"
export JIRA_EMAIL="you@example.com"
read -r -s -p "Jira API token: " JIRA_API_TOKEN && echo
export JIRA_API_TOKEN
npm run smoke:cloud
```

PowerShell:

```powershell
$env:JIRA_BASE_URL = "https://your-site.atlassian.net"
$env:JIRA_EMAIL = "you@example.com"
$secure = Read-Host "Jira API token" -AsSecureString
$env:JIRA_API_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
  [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
)
npm run smoke:cloud
```

Exit codes: `0` when there are no FAIL rows (PASS + SKIP only, including the env-gate
skip), `1` when any check FAILs.

## Expected output (abbreviated)

```text
PASS 0 tools/list - 39 tools, required read-only tool names present
PASS 1a jira_get_server_info - deploymentType=cloud
PASS 1b jira_get_myself - auth OK (active=true)
PASS 2 jira_list_projects - projects=DEMO query=DEMO matched=true
PASS 3 jira_get_project_meta - project=DEMO issueTypes=4
PASS 4 jira_search_issues (api/3/search/jql token pagination) - issues=4 pages=2 firstPageIsLast=false
PASS 5 jira_get_issue (description + comments/worklogs) - issue=DEMO-12 descriptionChars=184 comments=1 worklogs=0
PASS 6a jira_list_boards - boards=1 boardId=7
PASS 6b jira_get_board_issues (enhanced software/1.0) - boardId=7 issues=2 hasMore=true
PASS 6c jira_get_board_backlog (enhanced software/1.0) - boardId=7 issues=2 hasMore=false
PASS 7a jira_list_sprints (active,future) - boardId=7 sprints=1 sprintId=3
PASS 7b jira_get_sprint_issues (enhanced software/1.0) - sprintId=3 issues=2 hasMore=false
PASS 8 jira_list_transitions - issue=DEMO-12 transitions=4 withRequiredFields=1
PASS 9a jira_list_issue_links - issue=DEMO-12 links=1
PASS 9b jira_list_watchers - issue=DEMO-12 watchers=1 watchCount=1
PASS 9c jira_list_remote_links - issue=DEMO-12 remoteLinks=1
PASS 9d jira_list_saved_filters - filters=2
Summary: 17 passed, 0 failed, 0 skipped
```

Output contains only non-secret values (deployment type, project key, board/sprint/issue
keys and counts).

## What SKIP means

- **Missing env / non-Cloud target**: expected gate; nothing ran, exit 0.
- **No project / issues / boards / active-future sprints** (steps 2–9): the site has no
  sample data for that step; not a failure. Create sample data if you want coverage.
- **No ADF content sample (step 5)**: `jira_get_issue` read succeeded but the sampled
  issues had no description/comments/worklogs; add a description to an issue and rerun.
- **Kanban backlog (step 6c)**: `BACKLOG_NOT_AVAILABLE` is expected for Kanban boards.
- **No favourite filters / unexpected shape (step 9d)**: `jira_list_saved_filters`
  returned no favourite filters (or an unexpected response/permission error); not a
  failure — favourite a filter in Jira and rerun for coverage.

## What to inspect on FAIL

Map the failing step back to the v1.3.1 Cloud audit items (and the v1.4.0 enhanced
agile migration):

| Audit / area | Harness steps | Where to look |
|---|---|---|
| **A1** — Cloud detection/auth | 1a, 1b | `src/config.ts`, `src/client/InstanceProfile.ts`, `src/tools/jiraGetServerInfo.ts`, `jiraGetMyself.ts`; check `JIRA_EMAIL`/`JIRA_API_TOKEN` and that `JIRA_INSTANCE_TYPE` is `auto`/`cloud` |
| **A2** — `search/jql` token pagination | 4 | `src/tools/jiraSearchIssues.ts`, `src/util/pagination.ts`; expect `isLast`/`hasMore`/`nextPageToken` and no `total`; 410 means a legacy search path was used |
| **A3** — v3 ADF content (read side) | 5 | `src/tools/jiraGetIssue.ts`, `src/projection/issueDetail.ts`; write side (comment/worklog/transition ADF) is **not covered** |
| **A4** — v3 project meta `fields`-array | 3 | `src/tools/jiraGetProjectMeta.ts`; a 404/empty fallback or missing `issueTypes` points here |
| **A5** — link issues both sides (read side) | 9a | `src/tools/jiraIssueLinkTools.ts`; write side (`jira_link_issues`) is **not covered** |
| v1.4.0 enhanced agile reads | 6b, 6c, 7b | `src/agile/agileClient.ts` (`requestIssueListPage` / `ENHANCED_ISSUE_LIST_BASE`), board/sprint tool handlers; expect Cloud token metadata and `/rest/software/1.0` routing, 404/410 means routing/feature-flag mismatch |
| Supporting Cloud parity GETs | 2, 6a, 7a, 8, 9b, 9c, 9d | `src/tools/jiraListProjects.ts`, `jiraListBoards.ts`, `jiraListSprints.ts`, `jiraListTransitions.ts`, `jiraWatchers.ts`, `src/tools/jiraRemoteLinkTools.ts` (`api/3` remote links), `src/tools/jiraSavedFilterTools.ts` (`api/3` favourite filters) |

FAIL rows print the structured tool error code + redacted message (for example `JIRA_404`,
`JIRA_410`, `JIRA_400`, `CONFIG_MISSING`). A `JIRA_404`/`JIRA_410` on board/backlog/sprint
issue lists means the Cloud enhanced endpoint was not used or is unavailable.

## Not covered (write paths)

This harness is read-only. The following Cloud write fixes are deliberately out of scope:

- watcher add/remove (`jira_add_watcher` / `jira_remove_watcher`) — POST/DELETE plain body
- `jira_add_remote_link` — title default handling
- `jira_remove_remote_link` — DELETE write path (destructive; never called by the read-only harness)
- `jira_batch_transition_issues` — WRITE batch transition path; never called by the read-only harness
- `jira_run_saved_filter` — read-only, but deliberately not in the smoke harness because results/permissions depend on live filter data; `jira_list_saved_filters` (step 9d) covers the filter API read path instead
- `jira_link_issues` — requires both sides (inward + outward)
- `jira_add_comment` / `jira_add_worklog` — Cloud ADF write bodies
- `jira_transition_issue` — transition `fields` payload
- `jira_create_issue` / `jira_update_issue` — `customFields`, estimates, write-verify
- any other create/update/assign/delete/move tool

Do not point this harness at a production site expecting write verification; use the
optional integration tests (`JIRA_IT=1`, write scenario creates and deletes its own issue)
for write paths.
