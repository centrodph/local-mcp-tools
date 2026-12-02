import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { clampRestLimit, SnykClient } from '../src/snykClient.js';
import { createSnykMcpServer } from '../src/mcp/snykMcp.js';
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
    statusText: status === 200 ? 'OK' : 'Error',
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  };
}

describe('SnykClient REST and v1 API methods', () => {
  test('clamps REST limits to [10, 100]', () => {
    assert.equal(clampRestLimit(1), 10);
    assert.equal(clampRestLimit(5), 10);
    assert.equal(clampRestLimit(50), 50);
    assert.equal(clampRestLimit(500), 100);
    assert.equal(clampRestLimit(undefined, 25), 25);
  });

  test('resolves org by slug, paginates REST projects, calls v1 aggregated-issues, and parses JSON:API errors', async () => {
    const requests = [];
    const client = new SnykClient({
      apiToken: 'test-token',
      defaultOrg: 'ptadicherla',
      logger: silentLogger,
      fetchImpl: async (url, options = {}) => {
        const u = String(url);
        requests.push({
          url: u,
          method: options.method || 'GET',
          auth: options.headers?.Authorization,
          body: options.body ? JSON.parse(options.body) : null,
        });

        if (u.includes('/rest/orgs/bad-org')) {
          return httpResponse(404, { errors: [{ title: 'Not Found', detail: 'Org does not exist' }] });
        }
        if (u.includes('/rest/orgs?')) {
          return httpResponse(200, {
            data: [
              { id: '7d046855-5353-4a89-9fac-393343966289', attributes: { slug: 'ptadicherla', name: 'GCH Technologies' } },
            ],
            links: {},
          });
        }
        if (u.includes('/projects?') && !u.includes('starting_after=page2')) {
          return httpResponse(200, {
            data: [{ id: 'proj-1', attributes: { name: 'gchtech/repo-a:package.json', type: 'npm' } }],
            links: { next: '/rest/orgs/7d046855-5353-4a89-9fac-393343966289/projects?version=2024-10-15&limit=100&starting_after=page2' },
          });
        }
        if (u.includes('starting_after=page2')) {
          return httpResponse(200, {
            data: [{ id: 'proj-2', attributes: { name: 'gchtech/repo-b:package.json', type: 'npm' } }],
            links: {},
          });
        }
        if (u.includes('/v1/org/') && u.endsWith('/aggregated-issues')) {
          return httpResponse(200, {
            issues: [
              {
                id: 'SNYK-JS-MSGPACKR-22744130',
                issueType: 'vuln',
                pkgName: 'msgpackr',
                pkgVersions: ['2.1.3'],
                priorityScore: 721,
                issueData: { title: 'Inefficient Algorithmic Complexity', severity: 'high', cvssScore: 8.7 },
                fixInfo: { isUpgradable: true, fixedIn: ['2.1.4'], upgradePath: [false, 'bullmq@6.7.1', 'msgpackr@2.1.4'] },
              },
            ],
          });
        }
        return httpResponse(200, { data: [] });
      },
    });

    const org = await client.resolveOrg();
    assert.equal(org.id, '7d046855-5353-4a89-9fac-393343966289');
    assert.equal(org.slug, 'ptadicherla');

    const projects = await client.listProjects(org.id, { limit: 5, maxPages: 5 });
    assert.equal(projects.data.length, 2);
    assert.equal(projects.truncated, false);
    assert.match(requests[1].url, /limit=10/);
    assert.equal(requests[1].auth, 'token test-token');

    const agg = await client.getProjectAggregatedIssues(org.id, 'proj-1', { severities: ['high'] });
    assert.equal(agg.issues.length, 1);
    assert.equal(agg.issues[0].id, 'SNYK-JS-MSGPACKR-22744130');
    assert.equal(requests[3].method, 'POST');
    assert.deepEqual(requests[3].body.filters.severities, ['high']);

    await assert.rejects(
      () => client.restRequest('/rest/orgs/bad-org/projects'),
      /Not Found: Org does not exist/,
    );
  });
});

describe('Snyk Cloud MCP Server protocol integration', () => {
  async function setupConnectedPair(mockSnykClient) {
    const server = createSnykMcpServer({
      snykClient: mockSnykClient,
      logger: silentLogger,
      config: {
        configured: true,
        defaultOrg: 'ptadicherla',
        apiBaseUrl: 'https://api.snyk.io',
        appBaseUrl: 'https://app.snyk.io',
        apiVersion: '2024-10-15',
      },
    });
    const client = new Client({ name: 'test-snyk-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { server, client };
  }

  test('lists all 11 Snyk Cloud MCP tools and executes queries cleanly', async () => {
    const mockClient = {
      async getSelf() {
        return {
          id: 'user-1',
          attributes: {
            name: 'Gerardo Perrucci',
            username: 'gerardo',
            email: 'gerardo@example.com',
            default_org_context: 'org-uuid-1',
          },
        };
      },
      async listOrgs() {
        return {
          orgs: [{ id: 'org-uuid-1', slug: 'ptadicherla', name: 'GCH Technologies', groupId: null, isPersonal: false }],
          truncated: false,
        };
      },
      async resolveOrg() {
        return { id: 'org-uuid-1', slug: 'ptadicherla', name: 'GCH Technologies' };
      },
      async listTargets() {
        return {
          data: [
            {
              id: 'target-1',
              attributes: { display_name: 'gchtech/gch-account-service', url: 'https://bitbucket.org/gchtech/gch-account-service', is_private: true },
              relationships: { integration: { data: { attributes: { integration_type: 'bitbucket-connect-app' } } } },
            },
          ],
          truncated: false,
        };
      },
      async listProjects() {
        return {
          data: [
            {
              id: 'proj-npm',
              attributes: {
                name: 'gchtech/gch-account-service:package.json',
                type: 'npm',
                origin: 'bitbucket-connect-app',
                status: 'active',
                target_file: 'package.json',
                target_reference: 'main',
              },
              relationships: { target: { data: { id: 'target-1' } } },
              meta: { latest_issue_counts: { critical: 0, high: 1, medium: 0, low: 0, updated_at: '2026-12-01T10:00:00Z' } },
            },
            {
              id: 'proj-clean',
              attributes: {
                name: 'gchtech/gch-auth0:package.json',
                type: 'npm',
                origin: 'bitbucket-connect-app',
                status: 'active',
                target_file: 'package.json',
                target_reference: 'main',
              },
              meta: { latest_issue_counts: { critical: 0, high: 0, medium: 0, low: 0, updated_at: '2026-12-01T10:00:00Z' } },
            },
          ],
          truncated: false,
        };
      },
      async getProject(orgId, projectId) {
        return {
          id: projectId,
          attributes: { name: 'gchtech/gch-account-service:package.json', type: 'npm', status: 'active' },
          meta: { latest_issue_counts: { critical: 0, high: 1, medium: 0, low: 0 } },
        };
      },
      async listIssues() {
        return {
          data: [
            {
              id: 'issue-uuid-1',
              attributes: {
                key: 'SNYK-JS-MSGPACKR-22744130',
                title: 'Inefficient Algorithmic Complexity',
                type: 'package_vulnerability',
                effective_severity_level: 'high',
                status: 'open',
                ignored: false,
                risk: { score: { value: 721 } },
                classes: [{ id: 'CWE-407', source: 'CWE', type: 'weakness' }],
                problems: [
                  { id: 'SNYK-JS-MSGPACKR-22744130', source: 'SNYK', type: 'vulnerability', url: 'https://security.snyk.io/vuln/SNYK-JS-MSGPACKR-22744130' },
                  { id: 'CVE-2026-134812', source: 'CVE', type: 'vulnerability' },
                ],
                coordinates: [
                  {
                    is_upgradeable: true,
                    remedies: [{ meta: { data: { fixed_in: ['2.1.4'] } } }],
                    representations: [{ dependency: { package_name: 'msgpackr', package_version: '2.1.3' } }],
                  },
                ],
              },
              relationships: { scan_item: { data: { id: 'proj-npm' } } },
            },
          ],
          truncated: false,
        };
      },
      async getIssue(orgId, issueId) {
        return {
          id: issueId,
          attributes: {
            title: 'Inefficient Algorithmic Complexity',
            description: 'Quadratic decoding cost in msgpackr.',
            type: 'package_vulnerability',
            effective_severity_level: 'high',
            status: 'open',
          },
        };
      },
      async getProjectAggregatedIssues() {
        return {
          issues: [
            {
              id: 'SNYK-JS-MSGPACKR-22744130',
              issueType: 'vuln',
              pkgName: 'msgpackr',
              pkgVersions: ['2.1.3'],
              priorityScore: 721,
              issueData: {
                title: 'Inefficient Algorithmic Complexity',
                severity: 'high',
                cvssScore: 8.7,
                identifiers: { CVE: ['CVE-2026-134812'], CWE: ['CWE-407'] },
              },
              fixInfo: {
                isUpgradable: true,
                isFixable: true,
                fixedIn: ['2.1.4'],
                upgradePath: [false, 'bullmq@6.7.1', 'msgpackr@2.1.4'],
              },
              introducedThrough: [['bullmq@6.6.0', 'msgpackr@2.1.3']],
            },
          ],
        };
      },
      async getProjectIgnores() {
        return {
          'SNYK-JS-EXAMPLE-1': [{ '*': { reason: 'Not reachable', expires: '2027-01-01T00:00:00Z' } }],
        };
      },
    };

    const { server, client } = await setupConnectedPair(mockClient);
    try {
      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name);
      assert.equal(toolNames.length, 11);
      assert.ok(toolNames.includes('snyk_config'));
      assert.ok(toolNames.includes('snyk_whoami'));
      assert.ok(toolNames.includes('snyk_list_orgs'));
      assert.ok(toolNames.includes('snyk_list_targets'));
      assert.ok(toolNames.includes('snyk_list_projects'));
      assert.ok(toolNames.includes('snyk_get_project'));
      assert.ok(toolNames.includes('snyk_list_issues'));
      assert.ok(toolNames.includes('snyk_get_issue'));
      assert.ok(toolNames.includes('snyk_get_project_aggregated_issues'));
      assert.ok(toolNames.includes('snyk_get_project_ignores'));
      assert.ok(toolNames.includes('snyk_get_project_summary'));

      const cfg = JSON.parse((await client.callTool({ name: 'snyk_config', arguments: {} })).content[0].text);
      assert.equal(cfg.defaultOrg, 'ptadicherla');

      const whoami = JSON.parse((await client.callTool({ name: 'snyk_whoami', arguments: {} })).content[0].text);
      assert.equal(whoami.user.name, 'Gerardo Perrucci');
      assert.equal(whoami.organizations[0].projectsUrl, 'https://app.snyk.io/org/ptadicherla/projects');

      const projects = JSON.parse((await client.callTool({
        name: 'snyk_list_projects',
        arguments: { query: 'gch-account-service', onlyWithIssues: true },
      })).content[0].text);
      assert.equal(projects.totalReturned, 1);
      assert.equal(projects.projects[0].issueCounts.high, 1);
      assert.equal(projects.projects[0].webUrl, 'https://app.snyk.io/org/ptadicherla/project/proj-npm');

      const issues = JSON.parse((await client.callTool({
        name: 'snyk_list_issues',
        arguments: { projectId: 'proj-npm', query: 'msgpackr' },
      })).content[0].text);
      assert.equal(issues.totalReturned, 1);
      assert.equal(issues.issues[0].snykId, 'SNYK-JS-MSGPACKR-22744130');
      assert.deepEqual(issues.issues[0].cves, ['CVE-2026-134812']);
      assert.deepEqual(issues.issues[0].fixedIn, ['2.1.4']);

      const agg = JSON.parse((await client.callTool({
        name: 'snyk_get_project_aggregated_issues',
        arguments: { projectId: 'proj-npm' },
      })).content[0].text);
      assert.equal(agg.issues[0].priorityScore, 721);
      assert.deepEqual(agg.issues[0].upgradePath, [false, 'bullmq@6.7.1', 'msgpackr@2.1.4']);

      const ignores = JSON.parse((await client.callTool({
        name: 'snyk_get_project_ignores',
        arguments: { projectId: 'proj-npm' },
      })).content[0].text);
      assert.equal(ignores.totalIgnoredIssues, 1);

      const summary = JSON.parse((await client.callTool({
        name: 'snyk_get_project_summary',
        arguments: { query: 'gch-account-service' },
      })).content[0].text);
      assert.equal(summary.projectCount, 1);
      assert.equal(summary.totals.high, 1);
      assert.equal(summary.projects[0].openIssues.length, 1);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('Installer Snyk MCP support', () => {
  test('resolves snyk and all server definitions and preserves existing MCP entries', () => {
    assert.deepEqual(resolveServerDefinitions('snyk').map((s) => s.defaultName), ['tool-snyk']);
    assert.deepEqual(
      resolveServerDefinitions('all').map((s) => s.defaultName),
      ['tool-jira', 'tool-bitbucket', 'tool-snyk'],
    );

    const existing = {
      mcpServers: {
        'tool-jira': { command: '/usr/bin/node', args: ['/repo/src/mcpServer.js'] },
      },
    };
    const snykEntry = buildStdioServerEntry({
      projectRoot: '/repo',
      nodePath: '/usr/bin/node',
      scriptRelativePath: MCP_SERVERS.snyk.scriptRelativePath,
    });
    const merged = mergeMcpConfig(existing, 'tool-snyk', snykEntry);
    assert.ok(merged.mcpServers['tool-jira']);
    assert.deepEqual(merged.mcpServers['tool-snyk'], {
      command: '/usr/bin/node',
      args: ['/repo/src/snykMcpServer.js'],
    });
  });
});
