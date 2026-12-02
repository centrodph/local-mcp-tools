#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createSnykMcpServer } from './mcp/snykMcp.js';

async function main() {
  const server = createSnykMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[tool-snyk] Snyk Cloud MCP server running on stdio\n');
}

main().catch((error) => {
  process.stderr.write(`[tool-snyk] Fatal MCP startup error: ${error?.stack || error?.message || error}\n`);
  process.exit(1);
});
