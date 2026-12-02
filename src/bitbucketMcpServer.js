#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createBitbucketMcpServer } from './mcp/bitbucketMcp.js';

async function main() {
  const server = createBitbucketMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[tool-bitbucket] Bitbucket MCP server running on stdio\n');
}

main().catch((error) => {
  process.stderr.write(`[tool-bitbucket] Fatal MCP startup error: ${error?.stack || error?.message || error}\n`);
  process.exit(1);
});
