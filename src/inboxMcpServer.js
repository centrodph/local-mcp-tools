#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createInboxMcpServer } from './mcp/inboxMcp.js';

async function main() {
  const server = createInboxMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[tool-inbox] Agent Inbox & Notification MCP server running on stdio\n');
}

main().catch((error) => {
  process.stderr.write(`[tool-inbox] Fatal MCP startup error: ${error?.stack || error?.message || error}\n`);
  process.exit(1);
});
