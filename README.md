# Jira to Markdown Exporter

A Node.js tool to fetch tickets from Jira Cloud and export them into clean GitHub-Flavored Markdown (`.md`) files with YAML frontmatter, subtasks, linked issues, attachments metadata, and comments.

---

## ✨ Features

- **YAML Frontmatter**: Includes issue key, summary, issue type, status, priority, resolution, assignee, reporter, creator, timestamps, sprints, parent/epic, story points, and direct Jira URL.
- **GFM Markdown Conversion**: Converts rich Jira text (HTML and Atlassian Document Format) into clean markdown including headings, bold/italic, tables, code blocks, lists, quotes, and user mentions.
- **Sub-Tasks & Linked Issues**: Generates tables listing all related subtasks and linked issues with status, summary, and links.
- **Attachments**: Summarizes all attachments in a table. Supports downloading attachments locally with `--attachments` (`-a`), automatically relinking images in markdown to the local directory.
- **Comments**: Formats all comments chronologically with author and timestamp.
- **CLI & Interactive Modes**:
  - Run with direct ticket keys (single or multiple).
  - Search tickets using **JQL**.
  - Run interactively with zero arguments for guided prompts.
- **Web UI**: Built-in dashboard to fetch tickets, browse saved exports, and preview rendered HTML or raw Markdown.
- **Repository status**: Live Bitbucket pull-request board for a watched set of repositories, including review state and the latest pipeline result.

---

## 🚀 Setup

### 1. Requirements
- Node.js 18+
- Jira Cloud account with an API token

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Environment
Create or edit your `.env` file (see `.env.example`):

```env
JIRA_BASE_URL=https://your-domain.atlassian.net
JIRA_EMAIL=your-email@example.com
JIRA_API_TOKEN=your-jira-api-token

# Optional: Default output folder for markdown tickets (defaults to ./tickets)
OUTPUT_PATH=./tickets

# Optional: Server port for Web UI (defaults to 3099)
PORT=3099
```

> **How to get a Jira API Token:**
> 1. Log in to [Atlassian API Tokens](https://id.atlassian.com/manage-profile/security/api-tokens).
> 2. Click **Create API token**.
> 3. Copy the token into your `.env` file.

---

## 🌐 Web UI Interface

Start the web application server:
```bash
npm run web
# or
npm run server
```

Open **`http://localhost:3099`** in your browser to:
- Submit ticket keys or JQL queries through a form.
- Download attachments automatically.
- Browse and search saved tickets in the sidebar.
- Toggle between live HTML preview and raw Markdown.
- Delete or manage saved tickets.

Open **`http://localhost:3099/repositories`** for the live pull-request board. It lists open pull requests for the repositories in `REPOSITORIES`, limited to authors in `BITBUCKET_USERS`. Review state and the newest Bitbucket Pipeline are included, and the page refreshes every 30 seconds.

Open **`http://localhost:3099/activity`** for the developer activity dashboard. It presents:
- An interactive **Pie Chart** showing pull requests distributed by repository with percentage share.
- A **Repository Breakdown** table with columns for `Repository`, `PRs`, `Lines +`, `Lines -`, and `Commits`.
- Sub-tabs for **Pull Requests** (filtered by status and search) and **Commits** (with short hash and direct links).
- Configurable time ranges (7d, 15d, 30d, 60d) and repository filtering via the sidebar.
- Seamless navigation by clicking on any author name or user badge in the pull-request board.

`REPOSITORIES` is a comma-separated list of repository slugs. `BITBUCKET_USERS` is a comma-separated list of emails or display names. An email is matched to the Bitbucket author display name and, when Jira can resolve it, to the shared Atlassian account id. The board needs an API token with the Bitbucket scopes `read:repository:bitbucket`, `read:pullrequest:bitbucket`, and `read:pipeline:bitbucket`, set as `BITBUCKET_API_TOKEN`. Restart the server after changing `.env`.

---

## 📖 CLI Usage

### 1. Interactive Mode
Run without arguments to launch the interactive prompt:
```bash
npm start
```
You will be prompted to select whether to enter ticket keys or run a JQL query, choose an output folder, and choose whether to download attachments.

### 2. Export Single or Multiple Tickets
```bash
# Single ticket
npm start PROJ-101

# Multiple tickets
npm start PROJ-101 PROJ-102 PROJ-103
```

### 3. Export by JQL Query
Fetch tickets matching any valid Jira JQL query:
```bash
# Tickets in a project
npm start -- --jql "project = PROJ order by created desc" --max 10

# In-progress tickets assigned to current user
npm start -- --jql "assignee = currentUser() AND status = 'In Progress'"
```

### 4. Download Attachments Locally
Add the `-a` or `--attachments` flag to download all attachments into a `<KEY>_attachments/` subfolder and rewrite markdown image links to point locally:
```bash
npm start PROJ-101 -a
```

### 5. Custom Output Directory
Use `-o` or `--output` to specify where files should be written:
```bash
npm start PROJ-101 -o ./documentation/tickets
```

### 6. Output to Terminal (stdout)
Print directly to stdout (useful for piping into other CLI tools or previewing):
```bash
npm start PROJ-101 --stdout
```

---

## 🛠️ CLI Options Reference

```text
Usage: jira-to-md [options] [ticketKeys...]

Arguments:
  ticketKeys                  One or more Jira ticket keys (e.g. PROJ-101 PROJ-102)

Options:
  -V, --version               output the version number
  -q, --jql <query>           JQL search query to fetch matching tickets
  -o, --output <dir>          Output directory for markdown files
  -a, --attachments          Download attachment files locally into ticket folder
  -m, --max <number>          Maximum tickets to fetch with JQL search (default: 20)
  --stdout                    Print markdown to stdout instead of saving to file
  -h, --help                  display help for command
```

---

## 📄 Output Markdown Example

Each ticket produces a markdown file formatted like this:

```markdown
---
key: "PROJ-101"
title: "Implement authentication service"
type: "Task"
status: "In Progress"
priority: "High"
resolution: "Unresolved"
assignee: "Jane Doe"
reporter: "John Smith"
creator: "John Smith"
created: "2026-09-01T10:00:00.000Z"
updated: "2026-09-02T12:00:00.000Z"
labels: ["backend", "auth"]
components: ["auth-module"]
fixVersions: ["v1.0.0"]
parent: "PROJ-100"
sprints: ["Sprint 1"]
url: "https://your-domain.atlassian.net/browse/PROJ-101"
---

# [PROJ-101] Implement authentication service

> **Type:** Task | **Status:** `In Progress` | **Priority:** High | **Resolution:** Unresolved
> **Assignee:** Jane Doe | **Reporter:** John Smith
> **Sprint:** Sprint 1
> **Parent / Epic:** [PROJ-100](https://your-domain.atlassian.net/browse/PROJ-100) - Core Infrastructure
> **Jira URL:** [https://your-domain.atlassian.net/browse/PROJ-101](https://your-domain.atlassian.net/browse/PROJ-101)

## Description

User authentication flow requirements and details.

![diagram.png](./PROJ-101_attachments/diagram.png)

## Sub-Tasks (1)

| Status | Key | Summary | Assignee |
|---|---|---|---|
| `To Do` | [PROJ-102](https://your-domain.atlassian.net/browse/PROJ-102) | Configure JWT token validation | Jane Doe |

## Attachments (1)

| Filename | Size | Author | Date | Download / View |
|---|---|---|---|---|
| `diagram.png` | 120.5 KB | John Smith | 2026-09-01 | [Download](./PROJ-101_attachments/diagram.png) |

## Comments (1)

### 💬 John Smith — *2026-09-01T11:00:00.000Z*

Initial requirements finalized.

---
```

---

## 🧪 Running Tests

```bash
npm test
```
Runs unit tests validating ADF parsing, markdown conversion, YAML frontmatter generation, Bitbucket dashboards, and the Jira MCP server.

---

## 🤖 Jira, Bitbucket & Snyk MCP Servers (Cursor & Antigravity / AGY)

This repository exposes **Model Context Protocol (MCP)** servers for **Jira Cloud** (`tool-jira`), **Bitbucket Cloud** (`tool-bitbucket`), and **Snyk Cloud** (`tool-snyk`) so AI agents in **Cursor** and **Antigravity (AGY)** can read and execute actions directly using your `.env` credentials.

### Available Jira MCP Tools (`tool-jira`)
- **Read / Discovery**: `jira_whoami`, `jira_get_issue`, `jira_search_issues`, `jira_list_projects`, `jira_get_project_issue_types`, `jira_search_users`, `jira_get_transitions`, `jira_get_comments`
- **Write / Actions**: `jira_create_issue`, `jira_update_issue`, `jira_transition_issue`, `jira_add_comment`, `jira_assign_issue`, `jira_link_issues`, `jira_log_work`, `jira_export_issue_markdown`

### Available Bitbucket MCP Tools (`tool-bitbucket`)
- **Read / Discovery**: `bitbucket_config`, `bitbucket_list_repositories`, `bitbucket_list_pull_requests`, `bitbucket_get_pull_request`, `bitbucket_get_pr_diff`, `bitbucket_get_pr_comments`, `bitbucket_list_branches`, `bitbucket_list_commits`, `bitbucket_list_pipelines`, `bitbucket_get_pipeline_logs`, `bitbucket_get_releases`, `bitbucket_get_file`
- **Write / Actions**: `bitbucket_create_pull_request`, `bitbucket_update_pull_request`, `bitbucket_add_pr_comment`, `bitbucket_review_pull_request`, `bitbucket_merge_pull_request`, `bitbucket_decline_pull_request`

> Note: Read tools require `read:repository:bitbucket`, `read:pullrequest:bitbucket`, and `read:pipeline:bitbucket`. Write tools (creating/updating/commenting/reviewing/merging PRs) also require `write:pullrequest:bitbucket` on `BITBUCKET_API_TOKEN`.

### Available Snyk Cloud MCP Tools (`tool-snyk`)
- **Read / Discovery**: `snyk_config`, `snyk_whoami`, `snyk_list_orgs`, `snyk_list_targets`, `snyk_list_projects`, `snyk_get_project`, `snyk_list_issues`, `snyk_get_issue`, `snyk_get_project_aggregated_issues`, `snyk_get_project_ignores`, `snyk_get_project_summary`

> Note: Requires `SNYK_TOKEN` (and optionally `SNYK_CFG_ORG` or `SNYK_ORG`) in `.env` or your environment. Complements Snyk's local CLI MCP by exposing Snyk Cloud organizations, targets, monitored projects, and issues (`https://app.snyk.io/org/<slug>/projects`).

### One-Command Installation (Recommended — Stdio)
Install into both **Cursor** (`~/.cursor/mcp.json`) and **Antigravity / AGY** (`~/.gemini/config/mcp_config.json`), preserving any existing MCP servers:

```bash
# Preview changes without writing files
node scripts/install-mcp.js --all --server all --dry-run

# Install Jira, Bitbucket, and Snyk MCP servers on Cursor and AGY
npm run mcp:install

# Install a single MCP server (on both Cursor and AGY)
npm run mcp:install:jira
npm run mcp:install:bitbucket
npm run mcp:install:snyk

# Or target a specific client
npm run mcp:install:cursor
npm run mcp:install:agy

# Uninstall all
npm run mcp:uninstall
```

> By default, the installer registers stdio servers (`tool-jira`, `tool-bitbucket`, and `tool-snyk`) pointing to `src/mcpServer.js`, `src/bitbucketMcpServer.js`, and `src/snykMcpServer.js`, which automatically load credentials from this repository's `.env` (keeping secrets out of global config files). Pass `--embed-env` to embed the env vars directly into the MCP JSON file.

### Manual Configuration

#### Cursor (`~/.cursor/mcp.json`) & Antigravity / AGY (`~/.gemini/config/mcp_config.json`)
```json
{
  "mcpServers": {
    "tool-jira": {
      "command": "node",
      "args": ["/absolute/path/to/toolJira/src/mcpServer.js"]
    },
    "tool-bitbucket": {
      "command": "node",
      "args": ["/absolute/path/to/toolJira/src/bitbucketMcpServer.js"]
    },
    "tool-snyk": {
      "command": "node",
      "args": ["/absolute/path/to/toolJira/src/snykMcpServer.js"]
    }
  }
}
```

#### Optional: Streamable HTTP Transport
When running `npm run server`, the server also exposes stateless Streamable HTTP MCP endpoints at `http://localhost:3099/mcp` (Jira), `http://localhost:3099/mcp/bitbucket` (Bitbucket), and `http://localhost:3099/mcp/snyk` (Snyk):
```bash
node scripts/install-mcp.js --all --server all --transport http
```
