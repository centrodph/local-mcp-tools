# local-mcp-tools — Jira, Bitbucket, Snyk & Voice Toolkit + MCP Suite

A Node.js CLI, Web Dashboard, and **Model Context Protocol (MCP)** suite for **Jira Cloud**, **Bitbucket Cloud**, **Snyk Cloud**, and **Native macOS Voice & Alarms**.

Export Jira tickets to clean GitHub-Flavored Markdown, monitor Bitbucket pull requests, developer activity, team performance reports, and `release/vX.X.X` cuts, and expose Jira, Bitbucket, Snyk, and Spanish voice/alarm actions directly to AI agents in **Cursor**, **Antigravity (AGY)**, **GitHub Copilot CLI**, **Claude Code**, and **Claude Desktop**.

---

## ✨ Features

- **Jira to Markdown Exporter (CLI & Web UI `/`)**:
  - Exports tickets with YAML frontmatter (key, summary, type, status, priority, resolution, assignee, reporter, creator, timestamps, sprints, parent/epic, story points, Jira URL).
  - Converts Jira HTML and Atlassian Document Format (ADF) into clean GFM Markdown (headings, tables, code blocks, lists, quotes, user mentions).
  - Includes subtasks, linked issues, chronological comments, and optional local attachment downloads (`-a`).
- **Pull Request Board (`/repositories`)**:
  - Live Bitbucket Cloud PR board across watched `REPOSITORIES`, filtered by `BITBUCKET_USERS`.
  - Shows review/approval state, merge conflict detection, and the newest Bitbucket Pipeline status, auto-refreshing every 30 seconds.
  - **Copy for Teams**: Copies open PRs grouped by repository with direct links and age (`abierto hace X días/horas`), with optional toggles for drafts, conflicts, unreviewed PRs, and compact details.
- **Developer Activity Dashboard (`/activity`)**:
  - Interactive pie chart of PR distribution by repository, repository breakdown table (`PRs`, `Lines +`, `Lines -`, `Commits`), and searchable PR/Commit tabs across 7d/15d/30d/60d windows.
- **Team Performance Reports (`/reports`)**:
  - Generates comparative Jira + Bitbucket reports: resolved tickets (Stories/Bugs/Tasks), average & total `In Progress` cycle time, QA bounce tracking (`QA -> Dev`), PRs merged/reviewed, and commits.
  - Saves report snapshots locally in `./reports/` (gitignored) with history switching, JSON download, print view, and Microsoft Teams export.
- **Release Tracker (`/releases`)**:
  - Tracks branches following the `release/vX.X.X` convention across watched repositories.
  - Displays the **last 2 minor versions** per repository with the **creation (cut) date** and **last update date** (including patch branches), in both summary table and per-repo card views, with one-click **Copy for Teams** (list or compact table format).
- **MCP Servers for Cursor, Antigravity (AGY), GitHub Copilot CLI, Claude Code & Claude Desktop**:
  - **`tool-jira`** (16 read & write Jira Cloud tools)
  - **`tool-bitbucket`** (18 read & write Bitbucket Cloud tools)
  - **`tool-snyk`** (11 read-only Snyk Cloud org/target/project/issue tools)
  - **`tool-voice`** (6 native macOS Spanish voice & alarm tools using `say` and `afplay`)
  - **`tool-inbox`** (6 agent-to-user messaging & reply tools backed by a zero-dependency local daemon + lightweight native macOS SwiftUI Menu Bar app `AgentInbox.app`)
  - Supports both **Stdio** (zero background daemon required) and **Streamable HTTP** (`/mcp`, `/mcp/bitbucket`, `/mcp/snyk`, `/mcp/voice`).

---

## 🚀 Setup

### 1. Requirements
- Node.js 18+
- Atlassian API token(s) for Jira Cloud and/or Bitbucket Cloud
- Optional: Snyk API token (`https://app.snyk.io/account`)
- Optional: macOS (`say` and `afplay` built-in) for `tool-voice`

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Environment
Copy `.env.example` to `.env` and fill in your credentials:

```bash
cp .env.example .env
```

```env
# Jira Configuration
JIRA_BASE_URL=https://your-domain.atlassian.net
JIRA_EMAIL=your-email@example.com
JIRA_API_TOKEN=your-jira-api-token

# Optional: Default output folder for markdown tickets (defaults to ./tickets)
OUTPUT_PATH=./tickets

# Optional: Server port for Web UI & HTTP MCP endpoints (defaults to 3099)
PORT=3099

# Bitbucket Cloud Configuration (Dashboards + tool-bitbucket MCP)
# Read scopes: read:repository:bitbucket, read:pullrequest:bitbucket, read:pipeline:bitbucket
# Write scopes (for MCP PR actions): write:pullrequest:bitbucket
BITBUCKET_EMAIL=your-email@example.com
BITBUCKET_API_TOKEN=your-bitbucket-scoped-api-token
BITBUCKET_WORKSPACE=your-workspace
REPOSITORIES=my-backend,my-frontend,my-shared-sdk
BITBUCKET_USERS=jane.doe@example.com,john.smith@example.com

# Snyk Cloud MCP (tool-snyk)
SNYK_TOKEN=your-snyk-api-token
SNYK_CFG_ORG=your-snyk-org-slug

# Voice & Alarm MCP (tool-voice, native macOS `say` + `afplay`)
VOICE_DEFAULT_VOICE=Paulina
# VOICE_DEFAULT_RATE=190
VOICE_DEFAULT_SOUND=Glass
```

> **How to get an Atlassian API Token:**
> 1. Log in to [Atlassian API Tokens](https://id.atlassian.com/manage-profile/security/api-tokens).
> 2. Create a Jira token for `JIRA_API_TOKEN`, and a Bitbucket-scoped token for `BITBUCKET_API_TOKEN`.
> 3. Copy the tokens into your local `.env` file and restart the server after changes.

---

## 🌐 Web UI Interface

Start the web application server:
```bash
npm run web
# or
npm run server
```

Available pages:
- **`http://localhost:3099/`** — **Tickets**: Fetch tickets by key or JQL, download attachments, browse/search saved exports, toggle rendered HTML vs. raw Markdown, and delete saved files.
- **`http://localhost:3099/repositories`** — **Pull Requests**: Live PR board for `REPOSITORIES` filtered by `BITBUCKET_USERS`, with review state, merge conflicts, pipeline status, and **Copy for Teams** grouped by repository.
- **`http://localhost:3099/activity`** — **User Activity**: Developer PR pie chart, repository breakdown (`PRs`, `Lines +`, `Lines -`, `Commits`), and searchable PR/Commit lists over 7d/15d/30d/60d.
- **`http://localhost:3099/reports`** — **Team Reports**: Async generation of team Jira + Bitbucket reports with historical snapshots saved locally under `./reports/` and Teams/JSON export.
- **`http://localhost:3099/releases`** — **Releases**: Tracks the last 2 minor `release/vX.X.X` branches per repository with creation (cut) date and last update date, plus rich Teams copy.

---

## 📖 CLI Usage (Jira Exporter)

### 1. Interactive Mode
```bash
npm start
```

### 2. Export Single or Multiple Tickets
```bash
npm start PROJ-101
npm start PROJ-101 PROJ-102 PROJ-103
```

### 3. Export by JQL Query
```bash
npm start -- --jql "project = PROJ order by created desc" --max 10
npm start -- --jql "assignee = currentUser() AND status = 'In Progress'"
```

### 4. Additional Options
```bash
# Download attachments locally and rewrite image links
npm start PROJ-101 -a

# Custom output directory
npm start PROJ-101 -o ./documentation/tickets

# Print markdown directly to stdout
npm start PROJ-101 --stdout
```

```text
Usage: jira-to-md [options] [ticketKeys...]

Arguments:
  ticketKeys                  One or more Jira ticket keys (e.g. PROJ-101 PROJ-102)

Options:
  -V, --version               output the version number
  -q, --jql <query>           JQL search query to fetch matching tickets
  -o, --output <dir>          Output directory for markdown files
  -a, --attachments           Download attachment files locally into ticket folder
  -m, --max <number>          Maximum tickets to fetch with JQL search (default: 20)
  --stdout                    Print markdown to stdout instead of saving to file
  -h, --help                  display help for command
```

---

## 🤖 MCP Servers (Cursor, Antigravity / AGY, Copilot CLI, Claude Code & Claude Desktop)

This repository exposes **Model Context Protocol (MCP)** servers for **Jira Cloud** (`tool-jira`), **Bitbucket Cloud** (`tool-bitbucket`), **Snyk Cloud** (`tool-snyk`), and **Native macOS Voice & Alarms** (`tool-voice`) so AI agents across **Cursor**, **Antigravity (AGY)**, **GitHub Copilot CLI**, **Claude Code**, and **Claude Desktop** can read, execute actions, and speak/alert in Spanish directly from your machine.

### Available Jira MCP Tools (`tool-jira`)
- **Read / Discovery**: `jira_whoami`, `jira_get_issue`, `jira_search_issues`, `jira_list_projects`, `jira_get_project_issue_types`, `jira_search_users`, `jira_get_transitions`, `jira_get_comments`
- **Write / Actions**: `jira_create_issue`, `jira_update_issue`, `jira_transition_issue`, `jira_add_comment`, `jira_assign_issue`, `jira_link_issues`, `jira_log_work`, `jira_export_issue_markdown`

### Available Bitbucket MCP Tools (`tool-bitbucket`)
- **Read / Discovery**: `bitbucket_config`, `bitbucket_list_repositories`, `bitbucket_list_pull_requests`, `bitbucket_get_pull_request`, `bitbucket_get_pr_diff`, `bitbucket_get_pr_comments`, `bitbucket_list_branches`, `bitbucket_list_commits`, `bitbucket_list_pipelines`, `bitbucket_get_pipeline_logs`, `bitbucket_get_releases`, `bitbucket_get_file`
- **Write / Actions**: `bitbucket_create_pull_request`, `bitbucket_update_pull_request`, `bitbucket_add_pr_comment`, `bitbucket_review_pull_request`, `bitbucket_merge_pull_request`, `bitbucket_decline_pull_request`

> Note: Read tools require `read:repository:bitbucket`, `read:pullrequest:bitbucket`, and `read:pipeline:bitbucket`. Write tools also require `write:pullrequest:bitbucket` on `BITBUCKET_API_TOKEN`.

### Available Snyk Cloud MCP Tools (`tool-snyk`)
- **Read / Discovery**: `snyk_config`, `snyk_whoami`, `snyk_list_orgs`, `snyk_list_targets`, `snyk_list_projects`, `snyk_get_project`, `snyk_list_issues`, `snyk_get_issue`, `snyk_get_project_aggregated_issues`, `snyk_get_project_ignores`, `snyk_get_project_summary`

> Note: Requires `SNYK_TOKEN` (and optionally `SNYK_CFG_ORG` or `SNYK_ORG`) in `.env` or your environment.

### Available Voice & Alarm MCP Tools (`tool-voice`, macOS native)
- **Speech & Alerts**: `speak`, `play_alarm`, `notify`, `stop_audio`
- **Discovery**: `list_voices`, `list_sounds`

> Note: Uses macOS built-in `say` (Spanish voice `Paulina` / `Mónica` by default) and `afplay` (`/System/Library/Sounds/*.aiff` or custom local audio files) with an internal FIFO playback queue so consecutive calls never overlap. No API keys required.

### Available Agent Inbox MCP Tools (`tool-inbox`, macOS native Menu Bar app)
- **Messaging & Replies**: `inbox_send_message`, `inbox_update_message`, `inbox_reply_message`, `inbox_wait_for_reply`, `inbox_list_messages`, `inbox_get_message`
- **Categories**: `work_in_progress` (silent status), `need_attention` (first alert plays alarm sound + Spanish female voice, then repeats the alarm sound every 2 minutes until you reply/mute/resolve), `chat_communication` (normal thread with subtle chime).
- **Zero-dependency native macOS Menu Bar UI (`dist/AgentInbox.app`, ~760 KB)** — see full setup & usage guide in [`docs/AGENT_INBOX.md`](docs/AGENT_INBOX.md):
  ```bash
  npm run inbox:build-app      # Compiles macos/AgentInbox/main.swift with swiftc
  npm run inbox:open           # Launches AgentInbox.app in the macOS Menu Bar (auto-starts daemon on :3199)
  npm run mcp:install:inbox    # Installs tool-inbox MCP in Cursor, AGY, Copilot CLI, Claude Code & Claude Desktop
  ```

### One-Command Installation (Recommended — Stdio)
Install into **Cursor** (`~/.cursor/mcp.json`), **Antigravity / AGY** (`~/.gemini/config/mcp_config.json`), **GitHub Copilot CLI** (`~/.copilot/mcp-config.json`), **Claude Code CLI** (`~/.claude.json`), and **Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json`), preserving any existing MCP servers:

```bash
# Preview changes without writing files
node scripts/install-mcp.js --all --server all --dry-run

# Install all MCP servers (Jira, Bitbucket, Snyk, Voice, Inbox) on all global clients
npm run mcp:install

# Install a single MCP server across all global clients
npm run mcp:install:jira
npm run mcp:install:bitbucket
npm run mcp:install:snyk
npm run mcp:install:voice
npm run mcp:install:inbox

# Or target a specific client (installs all servers on that client)
npm run mcp:install:cursor
npm run mcp:install:agy
npm run mcp:install:copilot
npm run mcp:install:claude          # Claude Code + Claude Desktop
npm run mcp:install:claude-code
npm run mcp:install:claude-desktop

# Combine any client + server flag directly
node scripts/install-mcp.js --copilot --claude --server voice

# Uninstall all from all global clients
npm run mcp:uninstall
```

> By default, the installer registers stdio servers (`tool-jira`, `tool-bitbucket`, `tool-snyk`, `tool-voice`, `tool-inbox`) pointing to `src/mcpServer.js`, `src/bitbucketMcpServer.js`, `src/snykMcpServer.js`, `src/voiceMcpServer.js`, and `src/inboxMcpServer.js`, which load credentials from this repository's local `.env` (keeping secrets out of global config files). Pass `--embed-env` if you want to embed the env vars directly into the MCP JSON file.

### Manual Configuration

#### Cursor (`~/.cursor/mcp.json`), Antigravity (`~/.gemini/config/mcp_config.json`) & Claude Desktop (`claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "tool-jira": {
      "command": "node",
      "args": ["/absolute/path/to/local-mcp-tools/src/mcpServer.js"]
    },
    "tool-bitbucket": {
      "command": "node",
      "args": ["/absolute/path/to/local-mcp-tools/src/bitbucketMcpServer.js"]
    },
    "tool-snyk": {
      "command": "node",
      "args": ["/absolute/path/to/local-mcp-tools/src/snykMcpServer.js"]
    },
    "tool-voice": {
      "command": "node",
      "args": ["/absolute/path/to/local-mcp-tools/src/voiceMcpServer.js"]
    },
    "tool-inbox": {
      "command": "node",
      "args": ["/absolute/path/to/local-mcp-tools/src/inboxMcpServer.js"]
    }
  }
}
```

#### GitHub Copilot CLI (`~/.copilot/mcp-config.json`) & Claude Code CLI (`~/.claude.json`)
You can also register `tool-voice` (or any other server) using the official CLIs directly:
```bash
# GitHub Copilot CLI
copilot mcp add tool-voice -- node /absolute/path/to/local-mcp-tools/src/voiceMcpServer.js

# Claude Code CLI (global user scope)
claude mcp add --scope user --transport stdio tool-voice -- node /absolute/path/to/local-mcp-tools/src/voiceMcpServer.js
```

#### Optional: Streamable HTTP Transport
When running `npm run server`, the server also exposes stateless Streamable HTTP MCP endpoints at `http://localhost:3099/mcp` (Jira), `http://localhost:3099/mcp/bitbucket` (Bitbucket), `http://localhost:3099/mcp/snyk` (Snyk), and `http://localhost:3099/mcp/voice` (Voice):
```bash
node scripts/install-mcp.js --all --server all --transport http
```

---

## 🔒 Privacy & Security Notes

- `.env`, `tickets/`, and `reports/` are listed in `.gitignore` so API tokens, exported Jira issues, attachments, and team performance reports are never committed to version control.
- Structured logs redact sensitive fields (`token`, `authorization`, `password`, `secret`, `email`, `credential`).
- All MCP `*_config` tools omit tokens and secrets from their output.

---

## 🧪 Running Tests

```bash
npm test
```
Runs unit and protocol integration tests validating ADF conversion, Jira formatting, Bitbucket PR/Activity/Release dashboards, Team Reports, and the Jira/Bitbucket/Snyk/Voice MCP servers and installer.
