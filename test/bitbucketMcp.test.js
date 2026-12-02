import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BitbucketClient } from '../src/bitbucketClient.js';
import { createBitbucketMcpServer } from '../src/mcp/bitbucketMcp.js';
import {
  buildStdioServerEntry,
  MCP_SERVERS,
  mergeMcpConfig,
  resolveServerDefinitions,
} from '../scripts/install-mcp.js';

const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

function httpResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'status',
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  };
}

describe('BitbucketClient MCP read & write methods', () => {
  test('supports PR creation, comments (inline/reply), review actions, merge, decline, diff, and 204 responses', async () => {
    const requests = [];
    const client = new BitbucketClient({
      email: 'dev@example.com',
      apiToken: 'token',
      logger: silentLogger,
      fetchImpl: async (url, options = {}) => {
        requests.push({
          url: String(url),
          method: options.method || 'GET',
          body: options.body ? JSON.parse(options.body) : null,
        });
        if (String(url).endsWith('/diff')) {
          return httpResponse(200, 'diff --git a/a.js b/a.js\n+console.log(1);');
        }
        if (options.method === 'DELETE') {
          return httpResponse(204, '');
        }
        return httpResponse(200, { id: 99, state: 'OPEN' });
      },
    });

    const created = await client.createPullRequest('gchtech', 'ubid-backend', {
      title: 'Add Bitbucket MCP',
      sourceBranch: 'feat/bb-mcp',
      destinationBranch: 'main',
      description: 'Adds MCP tools',
      closeSourceBranch: true,
    });
    assert.equal(created.id, 99);

    const diff = await client.getPullRequestDiff('gchtech', 'ubid-backend', 99);
    assert.match(diff, /diff --git/);

    await client.addPullRequestComment('gchtech', 'ubid-backend', 99, {
      content: 'Looks good!',
      inline: { path: 'src/index.js', to: 42 },
    });
    await client.approvePullRequest('gchtech', 'ubid-backend', 99);
    await client.unapprovePullRequest('gchtech', 'ubid-backend', 99);
    await client.requestChangesPullRequest('gchtech', 'ubid-backend', 99);
    await client.mergePullRequest('gchtech', 'ubid-backend', 99, { mergeStrategy: 'squash', closeSourceBranch: true });
    await client.declinePullRequest('gchtech', 'ubid-backend', 99);

    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].body.source.branch.name, 'feat/bb-mcp');
    assert.equal(requests[0].body.destination.branch.name, 'main');
    assert.equal(requests[2].body.inline.path, 'src/index.js');
    assert.equal(requests[2].body.inline.to, 42);
    assert.equal(requests[4].method, 'DELETE');
    assert.match(requests[5].url, /\/request-changes$/);
    assert.equal(requests[6].body.merge_strategy, 'squash');
    assert.match(requests[7].url, /\/decline$/);
  });
});

describe('Bitbucket MCP Server protocol integration', () => {
  async function setupConnectedPair(mockBitbucketClient) {
    const server = createBitbucketMcpServer({
      bitbucketClient: mockBitbucketClient,
      logger: silentLogger,
      config: {
        configured: true,
        workspace: 'gchtech',
        repositories: ['ubid-backend', 'gch-auth0'],
        users: ['dev@example.com'],
        refreshIntervalMs: 30000,
        cacheTtlMs: 60000,
      },
    });
    const client = new Client({ name: 'test-bb-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { server, client };
  }

  test('lists all 18 Bitbucket MCP tools and executes read & write actions cleanly', async () => {
    const mockClient = {
      async listPullRequests({ repositorySlug }) {
        if (repositorySlug === 'ubid-backend') {
          return {
            values: [
              {
                id: 42,
                title: 'Add feature X',
                state: 'OPEN',
                draft: false,
                comment_count: 2,
                task_count: 0,
                created_on: '2026-11-28T10:00:00Z',
                updated_on: '2026-11-30T10:00:00Z',
                author: { display_name: 'Jane Doe' },
                source: { branch: { name: 'feat/x' } },
                destination: { branch: { name: 'main' } },
                participants: [],
                reviewers: [],
              },
            ],
            truncated: false,
          };
        }
        return { values: [], truncated: false };
      },
      async listPipelines() {
        return {
          values: [
            {
              build_number: 105,
              uuid: '{pipe-105}',
              state: { name: 'COMPLETED', result: { name: 'FAILED' } },
              target: { ref_name: 'feat/x', pullrequest: { id: 42 }, commit: { hash: '1234567890' } },
              created_on: '2026-11-30T10:05:00Z',
            },
          ],
          truncated: false,
        };
      },
      async getPullRequest(ws, repo, id) {
        return {
          id,
          title: 'Add feature X',
          description: 'Full PR description',
          state: 'OPEN',
          draft: false,
          comment_count: 2,
          task_count: 0,
          created_on: '2026-11-28T10:00:00Z',
          updated_on: '2026-11-30T10:00:00Z',
          author: { display_name: 'Jane Doe' },
          source: { branch: { name: 'feat/x' } },
          destination: { branch: { name: 'main' } },
          participants: [],
          reviewers: [],
        };
      },
      async getPullRequestConflicts() {
        return { hasConflict: false, conflictCount: 0, conflictingFiles: [] };
      },
      async getPullRequestDiffstat() {
        return { linesAdded: 25, linesRemoved: 4 };
      },
      async getPullRequestDiffstatDetailed() {
        return {
          files: [{ status: 'modified', oldPath: 'src/a.js', newPath: 'src/a.js', linesAdded: 25, linesRemoved: 4 }],
          linesAdded: 25,
          linesRemoved: 4,
          truncated: false,
        };
      },
      async getPullRequestDiff() {
        return 'diff --git a/src/a.js b/src/a.js\n+export const x = 1;';
      },
      async listPipelineSteps() {
        return {
          values: [{ uuid: '{step-1}', name: 'Test', state: { name: 'COMPLETED', result: { name: 'FAILED' } } }],
          truncated: false,
        };
      },
      async getPipelineStepLog() {
        return 'AssertionError: expected 1 to equal 2';
      },
      async createPullRequest(ws, repo, payload) {
        return {
          id: 77,
          title: payload.title,
          state: 'OPEN',
          source: { branch: { name: payload.sourceBranch } },
          destination: { branch: { name: payload.destinationBranch || 'main' } },
        };
      },
      async addPullRequestComment(ws, repo, id, payload) {
        return { id: 901, inline: payload.inline || null };
      },
      async approvePullRequest() {
        return { approved: true };
      },
      async mergePullRequest(ws, repo, id) {
        return { id, state: 'MERGED', merge_commit: { hash: 'deadbeef' } };
      },
    };

    const { server, client } = await setupConnectedPair(mockClient);
    try {
      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name);
      assert.equal(toolNames.length, 18);
      assert.ok(toolNames.includes('bitbucket_config'));
      assert.ok(toolNames.includes('bitbucket_list_pull_requests'));
      assert.ok(toolNames.includes('bitbucket_get_pr_diff'));
      assert.ok(toolNames.includes('bitbucket_get_pipeline_logs'));
      assert.ok(toolNames.includes('bitbucket_get_releases'));
      assert.ok(toolNames.includes('bitbucket_create_pull_request'));
      assert.ok(toolNames.includes('bitbucket_add_pr_comment'));
      assert.ok(toolNames.includes('bitbucket_review_pull_request'));
      assert.ok(toolNames.includes('bitbucket_merge_pull_request'));

      const cfg = JSON.parse((await client.callTool({ name: 'bitbucket_config', arguments: {} })).content[0].text);
      assert.equal(cfg.workspace, 'gchtech');
      assert.deepEqual(cfg.repositories, ['ubid-backend', 'gch-auth0']);

      const prs = JSON.parse((await client.callTool({ name: 'bitbucket_list_pull_requests', arguments: {} })).content[0].text);
      assert.equal(prs.totalPullRequests, 1);
      assert.equal(prs.repositories[0].pullRequests[0].buildState, 'FAILED');

      const diffRes = await client.callTool({
        name: 'bitbucket_get_pr_diff',
        arguments: { repository: 'ubid-backend', pullRequestId: 42 },
      });
      assert.match(diffRes.content[0].text, /Files changed: 1 \(\+25 \/ -4\)/);
      assert.match(diffRes.content[0].text, /export const x = 1/);

      const logs = JSON.parse((await client.callTool({
        name: 'bitbucket_get_pipeline_logs',
        arguments: { repository: 'ubid-backend', buildNumber: 105 },
      })).content[0].text);
      assert.equal(logs.steps[0].result, 'FAILED');
      assert.match(logs.steps[0].log, /AssertionError/);

      const created = JSON.parse((await client.callTool({
        name: 'bitbucket_create_pull_request',
        arguments: { repository: 'ubid-backend', title: 'New PR', sourceBranch: 'feat/y', destinationBranch: 'main' },
      })).content[0].text);
      assert.equal(created.id, 77);

      const comment = JSON.parse((await client.callTool({
        name: 'bitbucket_add_pr_comment',
        arguments: { repository: 'ubid-backend', pullRequestId: 77, content: 'Nit', filePath: 'src/a.js', toLine: 10 },
      })).content[0].text);
      assert.equal(comment.commentId, 901);
      assert.equal(comment.inline.path, 'src/a.js');

      const review = JSON.parse((await client.callTool({
        name: 'bitbucket_review_pull_request',
        arguments: { repository: 'ubid-backend', pullRequestId: 77, action: 'approve' },
      })).content[0].text);
      assert.equal(review.reviewed, true);

      const merged = JSON.parse((await client.callTool({
        name: 'bitbucket_merge_pull_request',
        arguments: { repository: 'ubid-backend', pullRequestId: 77, mergeStrategy: 'squash' },
      })).content[0].text);
      assert.equal(merged.state, 'MERGED');
      assert.equal(merged.mergeCommitHash, 'deadbeef');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('Installer Bitbucket MCP support', () => {
  test('resolves bitbucket and all server definitions and preserves existing MCP entries', () => {
    assert.deepEqual(resolveServerDefinitions('bitbucket').map((s) => s.defaultName), ['tool-bitbucket']);
    assert.deepEqual(resolveServerDefinitions('all').map((s) => s.defaultName), ['tool-jira', 'tool-bitbucket', 'tool-snyk']);

    const existing = {
      mcpServers: {
        'tool-jira': { command: '/usr/bin/node', args: ['/repo/src/mcpServer.js'] },
      },
    };
    const bbEntry = buildStdioServerEntry({
      projectRoot: '/repo',
      nodePath: '/usr/bin/node',
      scriptRelativePath: MCP_SERVERS.bitbucket.scriptRelativePath,
    });
    const merged = mergeMcpConfig(existing, 'tool-bitbucket', bbEntry);
    assert.ok(merged.mcpServers['tool-jira']);
    assert.deepEqual(merged.mcpServers['tool-bitbucket'], {
      command: '/usr/bin/node',
      args: ['/repo/src/bitbucketMcpServer.js'],
    });
  });
});
