#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createVoiceMcpServer } from './mcp/voiceMcp.js';

async function main() {
  const server = createVoiceMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[tool-voice] Native macOS Spanish Voice & Alarm MCP server running on stdio\n');
}

main().catch((error) => {
  process.stderr.write(`[tool-voice] Fatal MCP startup error: ${error?.stack || error?.message || error}\n`);
  process.exit(1);
});
