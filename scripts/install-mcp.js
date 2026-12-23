#!/usr/bin/env node

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..');
const PORT = process.env.PORT || 3099;

export const MCP_SERVERS = Object.freeze({
  jira: {
    id: 'jira',
    defaultName: 'tool-jira',
    scriptRelativePath: path.join('src', 'mcpServer.js'),
    httpPath: '/mcp',
    envKeys: ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'OUTPUT_PATH'],
  },
  bitbucket: {
    id: 'bitbucket',
    defaultName: 'tool-bitbucket',
    scriptRelativePath: path.join('src', 'bitbucketMcpServer.js'),
    httpPath: '/mcp/bitbucket',
    envKeys: ['BITBUCKET_EMAIL', 'BITBUCKET_API_TOKEN', 'BITBUCKET_WORKSPACE', 'REPOSITORIES', 'BITBUCKET_USERS'],
  },
  snyk: {
    id: 'snyk',
    defaultName: 'tool-snyk',
    scriptRelativePath: path.join('src', 'snykMcpServer.js'),
    httpPath: '/mcp/snyk',
    envKeys: ['SNYK_TOKEN', 'SNYK_CFG_ORG', 'SNYK_ORG', 'SNYK_API_BASE_URL', 'SNYK_API_VERSION'],
  },
  voice: {
    id: 'voice',
    defaultName: 'tool-voice',
    scriptRelativePath: path.join('src', 'voiceMcpServer.js'),
    httpPath: '/mcp/voice',
    envKeys: ['VOICE_DEFAULT_VOICE', 'VOICE_DEFAULT_RATE', 'VOICE_DEFAULT_SOUND'],
  },
  inbox: {
    id: 'inbox',
    defaultName: 'tool-inbox',
    scriptRelativePath: path.join('src', 'inboxMcpServer.js'),
    httpPath: '/mcp/inbox',
    envKeys: ['INBOX_PORT', 'INBOX_URL', 'INBOX_ALARM_INTERVAL_MS', 'INBOX_ALARM_SOUND', 'INBOX_STORE_PATH'],
  },
});

const DEFAULT_SERVER_NAME = MCP_SERVERS.jira.defaultName;
const DEFAULT_HTTP_URL = `http://localhost:${PORT}/mcp`;

/**
 * Builds the stdio MCP server config entry for the target client.
 * Uses the absolute Node binary path (`process.execPath`) so GUI apps (Cursor/AGY/Claude Desktop)
 * work reliably even when nvm/asdf is not loaded in their non-interactive PATH.
 *
 * @param {{
 *   projectRoot?: string,
 *   nodePath?: string,
 *   scriptRelativePath?: string,
 *   env?: Record<string, string>,
 *   format?: 'standard' | 'copilot' | 'claude-code',
 * }} [options]
 * @returns {object}
 */
export function buildStdioServerEntry(options = {}) {
  const root = options.projectRoot || PROJECT_ROOT;
  const nodePath = options.nodePath || process.execPath;
  const relScript = options.scriptRelativePath || MCP_SERVERS.jira.scriptRelativePath;
  const serverScript = path.join(root, relScript);
  const format = options.format || 'standard';

  const entry = {};
  if (format === 'copilot') {
    entry.type = 'local';
  } else if (format === 'claude-code') {
    entry.type = 'stdio';
  }

  entry.command = nodePath;
  entry.args = [serverScript];

  if (options.env && Object.keys(options.env).length > 0) {
    entry.env = { ...options.env };
  }

  if (format === 'copilot') {
    entry.tools = ['*'];
  }

  return entry;
}

/**
 * Builds the Streamable HTTP MCP server config entry for the target client.
 * @param {{ url?: string, format?: 'standard' | 'copilot' | 'claude-code' }} [options]
 * @returns {object}
 */
export function buildHttpServerEntry(options = {}) {
  const url = options.url || DEFAULT_HTTP_URL;
  const format = options.format || 'standard';
  if (format === 'copilot') {
    return { type: 'http', url, tools: ['*'] };
  }
  if (format === 'claude-code') {
    return { type: 'http', url };
  }
  return { url };
}

/**
 * Merges a server entry into an existing MCP config object without touching other servers.
 * @param {object} existingConfig
 * @param {string} serverName
 * @param {object} serverEntry
 * @returns {object}
 */
export function mergeMcpConfig(existingConfig, serverName, serverEntry) {
  const base = existingConfig && typeof existingConfig === 'object' ? { ...existingConfig } : {};
  const existingServers =
    base.mcpServers && typeof base.mcpServers === 'object' ? { ...base.mcpServers } : {};
  existingServers[serverName] = serverEntry;
  return {
    ...base,
    mcpServers: existingServers,
  };
}

/**
 * Removes a server entry from an existing MCP config object without touching other servers.
 * @param {object} existingConfig
 * @param {string} serverName
 * @returns {{ config: object, removed: boolean }}
 */
export function removeMcpConfig(existingConfig, serverName) {
  const base = existingConfig && typeof existingConfig === 'object' ? { ...existingConfig } : {};
  const existingServers =
    base.mcpServers && typeof base.mcpServers === 'object' ? { ...base.mcpServers } : {};
  const removed = Object.prototype.hasOwnProperty.call(existingServers, serverName);
  delete existingServers[serverName];
  return {
    config: {
      ...base,
      mcpServers: existingServers,
    },
    removed,
  };
}

function resolveClaudeDesktopConfigPath(homeDir, platform = process.platform) {
  if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'Claude', 'claude_desktop_config.json');
  }
  if (platform === 'linux') {
    return path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
  }
  return path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
}

/**
 * Resolves target config file paths for Cursor, Antigravity (AGY), GitHub Copilot CLI,
 * Claude Code CLI, and Claude Desktop.
 * @param {{
 *   cursor?: boolean,
 *   cursorProject?: boolean,
 *   agy?: boolean,
 *   copilot?: boolean,
 *   claude?: boolean,
 *   claudeCode?: boolean,
 *   claudeDesktop?: boolean,
 *   all?: boolean,
 *   homeDir?: string,
 *   cwd?: string,
 *   platform?: string,
 * }} flags
 * @returns {Array<{ client: string, path: string, format: 'standard' | 'copilot' | 'claude-code' }>}
 */
export function resolveTargets(flags = {}) {
  const homeDir = flags.homeDir || os.homedir();
  const cwd = flags.cwd || process.cwd();
  const platform = flags.platform || process.platform;
  const targets = [];

  const includeCursor = Boolean(flags.all || flags.cursor);
  const includeAgy = Boolean(flags.all || flags.agy);
  const includeCopilot = Boolean(flags.all || flags.copilot);
  const includeClaudeCode = Boolean(flags.all || flags.claude || flags.claudeCode);
  const includeClaudeDesktop = Boolean(flags.all || flags.claude || flags.claudeDesktop);

  if (includeCursor) {
    targets.push({
      client: 'Cursor (global)',
      path: path.join(homeDir, '.cursor', 'mcp.json'),
      format: 'standard',
    });
  }
  if (flags.cursorProject) {
    targets.push({
      client: 'Cursor (project)',
      path: path.join(cwd, '.cursor', 'mcp.json'),
      format: 'standard',
    });
  }
  if (includeAgy) {
    targets.push({
      client: 'Antigravity / AGY (global)',
      path: path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
      format: 'standard',
    });
  }
  if (includeCopilot) {
    targets.push({
      client: 'GitHub Copilot CLI (global)',
      path: path.join(homeDir, '.copilot', 'mcp-config.json'),
      format: 'copilot',
    });
  }
  if (includeClaudeCode) {
    targets.push({
      client: 'Claude Code CLI (global)',
      path: path.join(homeDir, '.claude.json'),
      format: 'claude-code',
    });
  }
  if (includeClaudeDesktop) {
    targets.push({
      client: 'Claude Desktop (global)',
      path: resolveClaudeDesktopConfigPath(homeDir, platform),
      format: 'standard',
    });
  }

  return targets;
}

/**
 * Resolves which MCP servers to install/uninstall based on `--server`.
 * @param {string} serverFlag
 * @returns {Array<typeof MCP_SERVERS.jira>}
 */
export function resolveServerDefinitions(serverFlag = 'all') {
  const normalized = String(serverFlag || 'all').trim().toLowerCase();
  if (normalized === 'all') {
    return [MCP_SERVERS.jira, MCP_SERVERS.bitbucket, MCP_SERVERS.snyk, MCP_SERVERS.voice, MCP_SERVERS.inbox];
  }
  if (normalized === 'jira') {
    return [MCP_SERVERS.jira];
  }
  if (normalized === 'bitbucket') {
    return [MCP_SERVERS.bitbucket];
  }
  if (normalized === 'snyk') {
    return [MCP_SERVERS.snyk];
  }
  if (normalized === 'voice') {
    return [MCP_SERVERS.voice];
  }
  if (normalized === 'inbox') {
    return [MCP_SERVERS.inbox];
  }
  throw new Error(`Invalid --server "${serverFlag}". Use "jira", "bitbucket", "snyk", "voice", "inbox", or "all".`);
}

/**
 * Parses CLI flags.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const flags = {
    cursor: false,
    cursorProject: false,
    agy: false,
    copilot: false,
    claude: false,
    claudeCode: false,
    claudeDesktop: false,
    all: false,
    uninstall: false,
    dryRun: false,
    embedEnv: false,
    transport: 'stdio',
    server: 'all',
    name: '',
    url: '',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--cursor') flags.cursor = true;
    else if (arg === '--cursor-project') flags.cursorProject = true;
    else if (arg === '--agy') flags.agy = true;
    else if (arg === '--copilot') flags.copilot = true;
    else if (arg === '--claude') flags.claude = true;
    else if (arg === '--claude-code') flags.claudeCode = true;
    else if (arg === '--claude-desktop') flags.claudeDesktop = true;
    else if (arg === '--all') flags.all = true;
    else if (arg === '--uninstall') flags.uninstall = true;
    else if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--embed-env') flags.embedEnv = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--transport' && argv[i + 1]) {
      flags.transport = argv[i + 1];
      i += 1;
    } else if (arg === '--server' && argv[i + 1]) {
      flags.server = argv[i + 1];
      i += 1;
    } else if (arg === '--name' && argv[i + 1]) {
      flags.name = argv[i + 1];
      i += 1;
    } else if (arg === '--url' && argv[i + 1]) {
      flags.url = argv[i + 1];
      i += 1;
    }
  }

  if (
    !flags.cursor
    && !flags.cursorProject
    && !flags.agy
    && !flags.copilot
    && !flags.claude
    && !flags.claudeCode
    && !flags.claudeDesktop
    && !flags.all
  ) {
    flags.all = true;
  }

  return flags;
}

function readJsonFileOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf-8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function loadEmbeddedEnv(keys) {
  const envPath = path.join(PROJECT_ROOT, '.env');
  const parsed = fs.existsSync(envPath) ? dotenv.parse(fs.readFileSync(envPath, 'utf-8')) : {};
  const env = {};
  for (const key of keys) {
    const val = (process.env[key] || parsed[key] || '').trim();
    if (val) env[key] = val;
  }
  return env;
}

function printHelp() {
  console.log(`
Usage: node scripts/install-mcp.js [options]

Install or uninstall the tool-jira, tool-bitbucket, tool-snyk, tool-voice, and tool-inbox MCP servers for
Cursor, Antigravity (AGY), GitHub Copilot CLI, Claude Code CLI, and Claude Desktop.

Options:
  --server <which>      Which MCP server(s): "all" (default), "jira", "bitbucket", "snyk", "voice", or "inbox"
  --all                 Install/uninstall for all global clients (Cursor, AGY, Copilot, Claude) (default)
  --cursor              Target Cursor global config (~/.cursor/mcp.json)
  --cursor-project      Target Cursor project config (./.cursor/mcp.json)
  --agy                 Target Antigravity global config (~/.gemini/config/mcp_config.json)
  --copilot             Target GitHub Copilot CLI config (~/.copilot/mcp-config.json)
  --claude              Target both Claude Code CLI (~/.claude.json) and Claude Desktop
  --claude-code         Target Claude Code CLI user config (~/.claude.json)
  --claude-desktop      Target Claude Desktop config (claude_desktop_config.json)
  --transport <mode>    Transport mode: "stdio" (default) or "http"
  --url <url>           Custom HTTP MCP URL when installing a single server with --transport http
  --name <name>         Custom server identifier when installing a single server (defaults: tool-jira, tool-bitbucket, tool-snyk, tool-voice, tool-inbox)
  --embed-env           Copy env vars from .env into the MCP JSON config
  --dry-run             Preview changes without writing any files
  --uninstall           Remove the MCP server entry from the target config(s)
  -h, --help            Show this help message
`);
}

function runCli() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    return;
  }

  if (!['stdio', 'http'].includes(flags.transport)) {
    console.error(`Invalid --transport "${flags.transport}". Use "stdio" or "http".`);
    process.exit(1);
  }

  let serverDefs;
  try {
    serverDefs = resolveServerDefinitions(flags.server);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const targets = resolveTargets(flags);

  for (const target of targets) {
    const serverItems = serverDefs.map((def) => {
      const serverName = serverDefs.length === 1 && flags.name ? flags.name : def.defaultName;
      const env = flags.embedEnv ? loadEmbeddedEnv(def.envKeys) : undefined;
      const httpUrl = serverDefs.length === 1 && flags.url ? flags.url : `http://localhost:${PORT}${def.httpPath}`;
      const entry =
        flags.transport === 'http'
          ? buildHttpServerEntry({ url: httpUrl, format: target.format })
          : buildStdioServerEntry({
            projectRoot: PROJECT_ROOT,
            scriptRelativePath: def.scriptRelativePath,
            env,
            format: target.format,
          });
      return { serverName, entry };
    });

    let config = readJsonFileOrEmpty(target.path);

    if (flags.uninstall) {
      const removedNames = [];
      for (const { serverName } of serverItems) {
        const res = removeMcpConfig(config, serverName);
        config = res.config;
        if (res.removed) removedNames.push(serverName);
      }
      if (removedNames.length === 0) {
        console.log(`[skip] ${target.client}: none of (${serverItems.map((s) => s.serverName).join(', ')}) found in ${target.path}`);
        continue;
      }
      if (flags.dryRun) {
        console.log(`[dry-run] Would remove ${removedNames.join(', ')} from ${target.path}`);
        console.log(JSON.stringify(config, null, 2));
      } else {
        fs.writeFileSync(target.path, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
        console.log(`[removed] ${target.client}: removed ${removedNames.join(', ')} from ${target.path}`);
      }
      continue;
    }

    for (const { serverName, entry } of serverItems) {
      config = mergeMcpConfig(config, serverName, entry);
    }

    const installedNames = serverItems.map((s) => s.serverName).join(', ');
    if (flags.dryRun) {
      console.log(`[dry-run] Would write (${installedNames}) to ${target.path} (${target.client}):`);
      console.log(JSON.stringify(config, null, 2));
    } else {
      fs.mkdirSync(path.dirname(target.path), { recursive: true });
      fs.writeFileSync(target.path, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
      console.log(`[installed] ${target.client}: added (${installedNames}) to ${target.path}`);
    }
  }

  if (!flags.dryRun && !flags.uninstall) {
    console.log('\nRestart Cursor / Antigravity / Copilot / Claude (or reload MCP servers) to activate the MCP tools.');
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runCli();
}
