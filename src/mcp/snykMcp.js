import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
  DEFAULT_SNYK_API_BASE_URL,
  DEFAULT_SNYK_API_VERSION,
  DEFAULT_SNYK_APP_BASE_URL,
  getSnykConfig,
} from '../snykConfig.js';
import { SnykClient } from '../snykClient.js';

/**
 * Stderr-only logger so MCP stdio JSON-RPC framing on stdout is never corrupted.
 */
const stderrLogger = {
  info(message, details) {
    process.stderr.write(`[tool-snyk] INFO ${message}${details ? ` ${JSON.stringify(details)}` : ''}\n`);
  },
  warn(message, details) {
    process.stderr.write(`[tool-snyk] WARN ${message}${details ? ` ${JSON.stringify(details)}` : ''}\n`);
  },
  error(message, details) {
    process.stderr.write(`[tool-snyk] ERROR ${message}${details ? ` ${JSON.stringify(details)}` : ''}\n`);
  },
};

const SEVERITY_ORDER = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

function safeTool(handler) {
  return async (args, extra) => {
    try {
      return await handler(args, extra);
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Error: ${error?.message || String(error)}`,
          },
        ],
      };
    }
  };
}

function jsonResult(data) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function buildProjectUrl(appBaseUrl, orgSlug, projectId) {
  const base = (appBaseUrl || DEFAULT_SNYK_APP_BASE_URL).replace(/\/+$/, '');
  return `${base}/org/${encodeURIComponent(orgSlug)}/project/${encodeURIComponent(projectId)}`;
}

function mapProject(raw, { orgSlug, appBaseUrl }) {
  const attrs = raw?.attributes || {};
  const counts = raw?.meta?.latest_issue_counts || null;
  const issueCounts = counts
    ? {
      critical: Number(counts.critical) || 0,
      high: Number(counts.high) || 0,
      medium: Number(counts.medium) || 0,
      low: Number(counts.low) || 0,
      total:
        (Number(counts.critical) || 0)
        + (Number(counts.high) || 0)
        + (Number(counts.medium) || 0)
        + (Number(counts.low) || 0),
      updatedAt: counts.updated_at || null,
    }
    : null;

  return {
    id: raw.id,
    name: attrs.name || '',
    type: attrs.type || '',
    origin: attrs.origin || '',
    status: attrs.status || '',
    targetFile: attrs.target_file || null,
    targetReference: attrs.target_reference || null,
    targetId: raw?.relationships?.target?.data?.id || null,
    created: attrs.created || null,
    readOnly: Boolean(attrs.read_only),
    tags: attrs.tags || [],
    issueCounts,
    webUrl: buildProjectUrl(appBaseUrl, orgSlug, raw.id),
  };
}

function projectMeetsMinSeverity(project, minSeverity) {
  if (!minSeverity || !project.issueCounts) return true;
  const c = project.issueCounts;
  if (minSeverity === 'critical') return c.critical > 0;
  if (minSeverity === 'high') return c.critical > 0 || c.high > 0;
  if (minSeverity === 'medium') return c.critical > 0 || c.high > 0 || c.medium > 0;
  if (minSeverity === 'low') return c.total > 0;
  return true;
}

function extractRestCoordinates(coordinates = []) {
  const dependencies = [];
  const sourceLocations = [];
  let isUpgradeable = false;
  let isPatchable = false;
  let isFixableSnyk = false;
  let isFixableUpstream = false;
  const fixedIn = new Set();

  for (const coord of coordinates) {
    if (coord.is_upgradeable) isUpgradeable = true;
    if (coord.is_patchable) isPatchable = true;
    if (coord.is_fixable_snyk) isFixableSnyk = true;
    if (coord.is_fixable_upstream) isFixableUpstream = true;

    for (const remedy of coord.remedies || []) {
      const fixedList = remedy?.meta?.data?.fixed_in;
      if (Array.isArray(fixedList)) {
        for (const v of fixedList) fixedIn.add(v);
      }
    }

    for (const rep of coord.representations || []) {
      if (rep.dependency) {
        dependencies.push({
          packageName: rep.dependency.package_name || null,
          packageVersion: rep.dependency.package_version || null,
        });
      }
      if (rep.sourceLocation) {
        sourceLocations.push({
          file: rep.sourceLocation.file || null,
          startLine: rep.sourceLocation.region?.start?.line ?? null,
          endLine: rep.sourceLocation.region?.end?.line ?? null,
        });
      }
    }
  }

  return {
    isUpgradeable,
    isPatchable,
    isFixableSnyk,
    isFixableUpstream,
    fixedIn: [...fixedIn],
    dependencies,
    sourceLocations,
  };
}

function mapRestIssue(raw, { includeDescription = false } = {}) {
  const attrs = raw?.attributes || {};
  const problems = (attrs.problems || []).map((p) => ({
    id: p.id,
    source: p.source,
    type: p.type,
    url: p.url || null,
  }));
  const classes = (attrs.classes || []).map((c) => ({
    id: c.id,
    source: c.source,
    type: c.type,
  }));
  const coords = extractRestCoordinates(attrs.coordinates);

  const snykProblem = problems.find((p) => p.source === 'SNYK');
  const cves = problems.filter((p) => p.source === 'CVE').map((p) => p.id);
  const cwes = classes.filter((c) => c.source === 'CWE').map((c) => c.id);

  const mapped = {
    id: raw.id,
    key: attrs.key || null,
    snykId: snykProblem?.id || null,
    title: attrs.title || '',
    type: attrs.type || '',
    severity: attrs.effective_severity_level || '',
    status: attrs.status || '',
    ignored: Boolean(attrs.ignored),
    riskScore: attrs.risk?.score?.value ?? null,
    cves,
    cwes,
    projectId: raw?.relationships?.scan_item?.data?.id || null,
    createdAt: attrs.created_at || null,
    updatedAt: attrs.updated_at || null,
    isUpgradeable: coords.isUpgradeable,
    isPatchable: coords.isPatchable,
    isFixableSnyk: coords.isFixableSnyk,
    isFixableUpstream: coords.isFixableUpstream,
    fixedIn: coords.fixedIn,
    dependencies: coords.dependencies,
    sourceLocations: coords.sourceLocations,
    advisoryUrl: snykProblem?.url || (snykProblem?.id ? `https://security.snyk.io/vuln/${snykProblem.id}` : null),
  };

  if (includeDescription) {
    mapped.description = attrs.description || '';
  }

  return mapped;
}

function mapAggregatedIssue(issue, { includeDescription = false } = {}) {
  const data = issue?.issueData || {};
  const fixInfo = issue?.fixInfo || {};
  const paths = (issue?.introducedThrough || []).map((entry) =>
    Array.isArray(entry) ? entry.join(' > ') : (entry?.kind || String(entry)),
  );

  const mapped = {
    id: issue.id,
    issueType: issue.issueType || null,
    pkgName: issue.pkgName || null,
    pkgVersions: issue.pkgVersions || [],
    title: data.title || '',
    severity: data.severity || '',
    priorityScore: issue.priorityScore ?? null,
    cvssScore: data.cvssScore ?? null,
    cvssV3: data.CVSSv3 || null,
    exploitMaturity: data.exploitMaturity || null,
    cves: data.identifiers?.CVE || [],
    cwes: data.identifiers?.CWE || [],
    isIgnored: Boolean(issue.isIgnored),
    isPatched: Boolean(issue.isPatched),
    isUpgradable: Boolean(fixInfo.isUpgradable),
    isPatchable: Boolean(fixInfo.isPatchable),
    isPinnable: Boolean(fixInfo.isPinnable),
    isFixable: Boolean(fixInfo.isFixable),
    fixedIn: fixInfo.fixedIn || [],
    upgradePath: fixInfo.upgradePath || [],
    introducedThrough: paths,
    advisoryUrl: data.url || `https://security.snyk.io/vuln/${issue.id}`,
  };

  if (includeDescription) {
    mapped.description = data.description || '';
  }

  return mapped;
}

/**
 * Creates a configured Snyk Cloud MCP server exposing organization, target, project, and issue tools.
 * Credentials are resolved lazily per call so `tools/list` always succeeds even if `.env` is not yet configured.
 *
 * @param {{ snykClient?: SnykClient, config?: object, logger?: object }} [dependencies]
 * @returns {McpServer}
 */
export function createSnykMcpServer(dependencies = {}) {
  const server = new McpServer({
    name: 'tool-snyk',
    version: '1.0.0',
  });
  const logger = dependencies.logger || stderrLogger;

  function resolveRuntime() {
    if (dependencies.snykClient) {
      const cfg = dependencies.config || {
        configured: true,
        defaultOrg: 'ptadicherla',
        apiBaseUrl: DEFAULT_SNYK_API_BASE_URL,
        appBaseUrl: DEFAULT_SNYK_APP_BASE_URL,
        apiVersion: DEFAULT_SNYK_API_VERSION,
      };
      return { client: dependencies.snykClient, config: cfg };
    }
    const config = dependencies.config || getSnykConfig();
    if (!config.configured) {
      throw new Error(config.configurationError || 'Snyk is not configured. Set SNYK_TOKEN in .env.');
    }
    const client = new SnykClient({
      apiToken: config.apiToken,
      defaultOrg: config.defaultOrg,
      apiBaseUrl: config.apiBaseUrl,
      apiVersion: config.apiVersion,
      logger,
    });
    return { client, config };
  }

  // 1. Show Snyk MCP configuration (without secrets)
  server.registerTool(
    'snyk_config',
    {
      title: 'Snyk Cloud Configuration',
      description: 'Return the configured Snyk API URL, default organization slug/ID, and configuration status (without secrets).',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safeTool(async () => {
      const config = dependencies.config || getSnykConfig();
      return jsonResult({
        configured: Boolean(config.configured ?? true),
        defaultOrg: config.defaultOrg || null,
        apiBaseUrl: config.apiBaseUrl || DEFAULT_SNYK_API_BASE_URL,
        appBaseUrl: config.appBaseUrl || DEFAULT_SNYK_APP_BASE_URL,
        apiVersion: config.apiVersion || DEFAULT_SNYK_API_VERSION,
        configurationError: config.configurationError || null,
      });
    }),
  );

  // 2. Whoami + accessible organizations
  server.registerTool(
    'snyk_whoami',
    {
      title: 'Snyk Whoami',
      description: 'Verify Snyk API credentials and return the authenticated user profile and accessible Snyk organizations.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async () => {
      const { client, config } = resolveRuntime();
      const [self, orgsRes] = await Promise.all([
        client.getSelf(),
        client.listOrgs({ limit: 100, maxPages: 3 }),
      ]);

      return jsonResult({
        user: self
          ? {
            id: self.id,
            name: self.attributes?.name || '',
            username: self.attributes?.username || '',
            email: self.attributes?.email || '',
            defaultOrgId: self.attributes?.default_org_context || null,
          }
          : null,
        configuredDefaultOrg: config.defaultOrg || null,
        organizations: orgsRes.orgs.map((o) => ({
          ...o,
          projectsUrl: `${(config.appBaseUrl || DEFAULT_SNYK_APP_BASE_URL).replace(/\/+$/, '')}/org/${encodeURIComponent(o.slug)}/projects`,
        })),
      });
    }),
  );

  // 3. List organizations
  server.registerTool(
    'snyk_list_orgs',
    {
      title: 'List Snyk Organizations',
      description: 'List Snyk organizations accessible to the configured SNYK_TOKEN with their UUID, slug, and name.',
      inputSchema: {
        query: z.string().optional().describe('Optional case-insensitive filter on org name or slug'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ query }) => {
      const { client, config } = resolveRuntime();
      const { orgs, truncated } = await client.listOrgs({ limit: 100, maxPages: 5 });
      const needle = (query || '').trim().toLowerCase();
      const filtered = needle
        ? orgs.filter((o) => o.name.toLowerCase().includes(needle) || o.slug.toLowerCase().includes(needle))
        : orgs;

      return jsonResult({
        totalReturned: filtered.length,
        truncated,
        organizations: filtered.map((o) => ({
          ...o,
          projectsUrl: `${(config.appBaseUrl || DEFAULT_SNYK_APP_BASE_URL).replace(/\/+$/, '')}/org/${encodeURIComponent(o.slug)}/projects`,
        })),
      });
    }),
  );

  // 4. List targets (repositories)
  server.registerTool(
    'snyk_list_targets',
    {
      title: 'List Snyk Targets (Repositories)',
      description: 'List Snyk targets (connected repositories / container registries) in a Snyk organization.',
      inputSchema: {
        org: z.string().optional().describe('Snyk org slug, name, or UUID (defaults to SNYK_CFG_ORG / SNYK_ORG)'),
        query: z.string().optional().describe('Optional case-insensitive substring filter on target display name (e.g. "gch-account-service")'),
        origin: z.string().optional().describe('Optional origin filter (e.g. bitbucket-connect-app, github, cli)'),
        excludeEmpty: z.boolean().default(true).describe('Exclude targets with no monitored projects'),
        limit: z.number().int().min(1).max(200).default(50).describe('Maximum targets to return'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ org, query, origin, excludeEmpty, limit }) => {
      const { client } = resolveRuntime();
      const resolvedOrg = await client.resolveOrg(org);
      const page = await client.listTargets(resolvedOrg.id, {
        origin,
        excludeEmpty,
        limit: 100,
        maxPages: 10,
      });

      const needle = (query || '').trim().toLowerCase();
      let targets = page.data.map((t) => ({
        id: t.id,
        displayName: t.attributes?.display_name || '',
        url: t.attributes?.url || null,
        isPrivate: Boolean(t.attributes?.is_private),
        createdAt: t.attributes?.created_at || null,
        integrationType: t.relationships?.integration?.data?.attributes?.integration_type || null,
      }));

      if (needle) {
        targets = targets.filter((t) => t.displayName.toLowerCase().includes(needle));
      }

      return jsonResult({
        org: resolvedOrg,
        totalMatched: targets.length,
        totalReturned: Math.min(targets.length, limit),
        truncated: page.truncated || targets.length > limit,
        targets: targets.slice(0, limit),
      });
    }),
  );

  // 5. List projects with issue counts
  server.registerTool(
    'snyk_list_projects',
    {
      title: 'List Snyk Projects',
      description: 'List monitored Snyk projects in an organization (e.g. https://app.snyk.io/org/<slug>/projects) with latest critical/high/medium/low issue counts.',
      inputSchema: {
        org: z.string().optional().describe('Snyk org slug, name, or UUID (defaults to SNYK_CFG_ORG / SNYK_ORG)'),
        query: z.string().optional().describe('Case-insensitive substring filter on project name or target file (e.g. "gch-account-service")'),
        targetId: z.string().optional().describe('Optional target UUID from snyk_list_targets to scope projects to a single repository'),
        types: z.array(z.string()).optional().describe('Optional project type filter, e.g. ["npm", "pnpm", "sast", "dockerfile", "terraformconfig"]'),
        origins: z.array(z.string()).optional().describe('Optional origin filter, e.g. ["bitbucket-connect-app", "cli"]'),
        onlyWithIssues: z.boolean().default(false).describe('If true, only return projects that currently have at least one open issue'),
        minSeverity: z.enum(['critical', 'high', 'medium', 'low']).optional().describe('Optional minimum severity filter (returns projects with >= 1 issue at or above this severity)'),
        limit: z.number().int().min(1).max(200).default(50).describe('Maximum projects to return'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ org, query, targetId, types, origins, onlyWithIssues, minSeverity, limit }) => {
      const { client, config } = resolveRuntime();
      const resolvedOrg = await client.resolveOrg(org);
      const page = await client.listProjects(resolvedOrg.id, {
        targetId,
        types,
        origins,
        includeIssueCounts: true,
        limit: 100,
        maxPages: 10,
      });

      const needle = (query || '').trim().toLowerCase();
      let projects = page.data.map((raw) =>
        mapProject(raw, { orgSlug: resolvedOrg.slug, appBaseUrl: config.appBaseUrl }),
      );

      if (needle) {
        projects = projects.filter(
          (p) =>
            p.name.toLowerCase().includes(needle)
            || (p.targetFile || '').toLowerCase().includes(needle),
        );
      }
      if (onlyWithIssues) {
        projects = projects.filter((p) => (p.issueCounts?.total || 0) > 0);
      }
      if (minSeverity) {
        projects = projects.filter((p) => projectMeetsMinSeverity(p, minSeverity));
      }

      // Sort by highest severity issues first, then name
      projects.sort((a, b) => {
        const ca = a.issueCounts || { critical: 0, high: 0, medium: 0, low: 0 };
        const cb = b.issueCounts || { critical: 0, high: 0, medium: 0, low: 0 };
        return (
          cb.critical - ca.critical
          || cb.high - ca.high
          || cb.medium - ca.medium
          || cb.low - ca.low
          || a.name.localeCompare(b.name)
        );
      });

      return jsonResult({
        org: resolvedOrg,
        projectsUrl: `${(config.appBaseUrl || DEFAULT_SNYK_APP_BASE_URL).replace(/\/+$/, '')}/org/${encodeURIComponent(resolvedOrg.slug)}/projects`,
        totalMatched: projects.length,
        totalReturned: Math.min(projects.length, limit),
        truncated: page.truncated || projects.length > limit,
        projects: projects.slice(0, limit),
      });
    }),
  );

  // 6. Get single project details
  server.registerTool(
    'snyk_get_project',
    {
      title: 'Get Snyk Project',
      description: 'Fetch metadata and latest issue counts for a single Snyk project by UUID.',
      inputSchema: {
        projectId: z.string().min(1).describe('Snyk project UUID'),
        org: z.string().optional().describe('Snyk org slug, name, or UUID (defaults to SNYK_CFG_ORG / SNYK_ORG)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ projectId, org }) => {
      const { client, config } = resolveRuntime();
      const resolvedOrg = await client.resolveOrg(org);
      const raw = await client.getProject(resolvedOrg.id, projectId.trim(), { includeIssueCounts: true });
      if (!raw) {
        throw new Error(`Project "${projectId}" not found in org "${resolvedOrg.slug}".`);
      }
      return jsonResult({
        org: resolvedOrg,
        project: mapProject(raw, { orgSlug: resolvedOrg.slug, appBaseUrl: config.appBaseUrl }),
      });
    }),
  );

  // 7. List issues (REST API — works for SCA, SAST, IaC, Container, License)
  server.registerTool(
    'snyk_list_issues',
    {
      title: 'List Snyk Issues',
      description: 'List Snyk issues (SCA vulnerabilities, SAST code issues, IaC misconfigurations, licenses) across an org or scoped to a specific projectId.',
      inputSchema: {
        org: z.string().optional().describe('Snyk org slug, name, or UUID (defaults to SNYK_CFG_ORG / SNYK_ORG)'),
        projectId: z.string().optional().describe('Optional Snyk project UUID to scope issues to one project'),
        severities: z.array(z.enum(['critical', 'high', 'medium', 'low'])).optional().describe('Filter by effective severity levels'),
        types: z.array(z.enum(['package_vulnerability', 'license', 'code', 'config', 'cloud', 'custom'])).optional().describe('Filter by issue type'),
        status: z.enum(['open', 'resolved']).default('open').describe('Issue status filter (default: open)'),
        ignored: z.boolean().optional().describe('Filter by ignored state (true = ignored only, false = non-ignored only)'),
        query: z.string().optional().describe('Optional case-insensitive substring filter on title, SNYK ID, CVE, CWE, package name, or file path'),
        limit: z.number().int().min(1).max(200).default(50).describe('Maximum issues to return'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ org, projectId, severities, types, status, ignored, query, limit }) => {
      const { client } = resolveRuntime();
      const resolvedOrg = await client.resolveOrg(org);
      const page = await client.listIssues(resolvedOrg.id, {
        projectId: projectId ? projectId.trim() : undefined,
        severities,
        types,
        status,
        ignored,
        limit: 100,
        maxPages: 5,
      });

      let issues = page.data.map((raw) => mapRestIssue(raw, { includeDescription: false }));
      const needle = (query || '').trim().toLowerCase();
      if (needle) {
        issues = issues.filter((iss) => {
          const hay = [
            iss.title,
            iss.snykId,
            iss.key,
            ...iss.cves,
            ...iss.cwes,
            ...iss.dependencies.map((d) => `${d.packageName}@${d.packageVersion}`),
            ...iss.sourceLocations.map((s) => s.file || ''),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return hay.includes(needle);
        });
      }

      issues.sort((a, b) => (SEVERITY_ORDER[b.severity] || 0) - (SEVERITY_ORDER[a.severity] || 0));

      return jsonResult({
        org: resolvedOrg,
        projectId: projectId || null,
        status,
        totalMatched: issues.length,
        totalReturned: Math.min(issues.length, limit),
        truncated: page.truncated || issues.length > limit,
        issues: issues.slice(0, limit),
      });
    }),
  );

  // 8. Get single REST issue details
  server.registerTool(
    'snyk_get_issue',
    {
      title: 'Get Snyk Issue Details',
      description: 'Fetch full details of a single Snyk REST issue by UUID, including description, CWEs, CVEs, remedies, and affected dependencies or source locations.',
      inputSchema: {
        issueId: z.string().min(1).describe('Snyk REST issue UUID (from snyk_list_issues)'),
        org: z.string().optional().describe('Snyk org slug, name, or UUID (defaults to SNYK_CFG_ORG / SNYK_ORG)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ issueId, org }) => {
      const { client } = resolveRuntime();
      const resolvedOrg = await client.resolveOrg(org);
      const raw = await client.getIssue(resolvedOrg.id, issueId.trim());
      if (!raw) {
        throw new Error(`Issue "${issueId}" not found in org "${resolvedOrg.slug}".`);
      }
      return jsonResult({
        org: resolvedOrg,
        issue: mapRestIssue(raw, { includeDescription: true }),
      });
    }),
  );

  // 9. Get rich SCA aggregated issues for a dependency project (v1 API)
  server.registerTool(
    'snyk_get_project_aggregated_issues',
    {
      title: 'Get Snyk Project Aggregated SCA Issues',
      description: 'Fetch detailed open-source dependency issues for a Snyk SCA project (npm, pnpm, yarn, pip, maven, etc.), including introducedThrough paths, upgradePath, fixedIn, priorityScore, CVSS, CVE, and CWE.',
      inputSchema: {
        projectId: z.string().min(1).describe('Snyk project UUID'),
        org: z.string().optional().describe('Snyk org slug, name, or UUID (defaults to SNYK_CFG_ORG / SNYK_ORG)'),
        severities: z.array(z.enum(['critical', 'high', 'medium', 'low'])).optional().describe('Filter by severity'),
        types: z.array(z.enum(['vuln', 'license'])).optional().describe('Filter by v1 issue type (vuln or license)'),
        ignored: z.boolean().default(false).describe('Include ignored issues (default: false)'),
        includeDescription: z.boolean().default(false).describe('Include full vulnerability markdown descriptions'),
        limit: z.number().int().min(1).max(200).default(50).describe('Maximum issues to return'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ projectId, org, severities, types, ignored, includeDescription, limit }) => {
      const { client, config } = resolveRuntime();
      const resolvedOrg = await client.resolveOrg(org);
      const res = await client.getProjectAggregatedIssues(resolvedOrg.id, projectId.trim(), {
        severities,
        types,
        ignored,
        includeDescription,
        includeIntroducedThrough: true,
      });

      const issues = (res?.issues || [])
        .map((iss) => mapAggregatedIssue(iss, { includeDescription }))
        .sort(
          (a, b) =>
            (SEVERITY_ORDER[b.severity] || 0) - (SEVERITY_ORDER[a.severity] || 0)
            || (b.priorityScore || 0) - (a.priorityScore || 0),
        );

      return jsonResult({
        org: resolvedOrg,
        projectId: projectId.trim(),
        projectUrl: buildProjectUrl(config.appBaseUrl, resolvedOrg.slug, projectId.trim()),
        totalMatched: issues.length,
        totalReturned: Math.min(issues.length, limit),
        issues: issues.slice(0, limit),
      });
    }),
  );

  // 10. Get active ignore rules for a project
  server.registerTool(
    'snyk_get_project_ignores',
    {
      title: 'Get Snyk Project Ignores',
      description: 'List active Snyk ignore rules configured on a project (issue IDs, paths, reasons, and expiration dates).',
      inputSchema: {
        projectId: z.string().min(1).describe('Snyk project UUID'),
        org: z.string().optional().describe('Snyk org slug, name, or UUID (defaults to SNYK_CFG_ORG / SNYK_ORG)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ projectId, org }) => {
      const { client } = resolveRuntime();
      const resolvedOrg = await client.resolveOrg(org);
      const raw = await client.getProjectIgnores(resolvedOrg.id, projectId.trim());
      const ignoreEntries = Object.entries(raw || {}).map(([issueId, rules]) => ({
        issueId,
        rules,
      }));

      return jsonResult({
        org: resolvedOrg,
        projectId: projectId.trim(),
        totalIgnoredIssues: ignoreEntries.length,
        ignores: ignoreEntries,
      });
    }),
  );

  // 11. High-level repository / project security summary
  server.registerTool(
    'snyk_get_project_summary',
    {
      title: 'Get Snyk Repository / Project Summary',
      description: 'Find all Snyk projects matching a repository or name substring (e.g. "gch-account-service") and return aggregated severity counts plus top open issues.',
      inputSchema: {
        query: z.string().min(1).describe('Repository or project name substring, e.g. "gch-account-service"'),
        org: z.string().optional().describe('Snyk org slug, name, or UUID (defaults to SNYK_CFG_ORG / SNYK_ORG)'),
        includeIssues: z.boolean().default(true).describe('Fetch top open issues for matching projects that have open findings'),
        maxIssuesPerProject: z.number().int().min(1).max(50).default(15).describe('Max open issues to include per project'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ query, org, includeIssues, maxIssuesPerProject }) => {
      const { client, config } = resolveRuntime();
      const resolvedOrg = await client.resolveOrg(org);
      const page = await client.listProjects(resolvedOrg.id, {
        includeIssueCounts: true,
        limit: 100,
        maxPages: 10,
      });

      const needle = query.trim().toLowerCase();
      const matched = page.data
        .map((raw) => mapProject(raw, { orgSlug: resolvedOrg.slug, appBaseUrl: config.appBaseUrl }))
        .filter(
          (p) =>
            p.name.toLowerCase().includes(needle)
            || (p.targetFile || '').toLowerCase().includes(needle),
        );

      const totals = matched.reduce(
        (acc, p) => {
          if (p.issueCounts) {
            acc.critical += p.issueCounts.critical;
            acc.high += p.issueCounts.high;
            acc.medium += p.issueCounts.medium;
            acc.low += p.issueCounts.low;
            acc.total += p.issueCounts.total;
          }
          return acc;
        },
        { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
      );

      const detailedProjects = await Promise.all(
        matched.map(async (project) => {
          if (!includeIssues || !project.issueCounts || project.issueCounts.total === 0) {
            return { ...project, openIssues: [] };
          }
          try {
            const issPage = await client.listIssues(resolvedOrg.id, {
              projectId: project.id,
              status: 'open',
              ignored: false,
              limit: Math.max(10, maxIssuesPerProject),
              maxPages: 1,
            });
            const openIssues = issPage.data
              .map((raw) => mapRestIssue(raw, { includeDescription: false }))
              .sort((a, b) => (SEVERITY_ORDER[b.severity] || 0) - (SEVERITY_ORDER[a.severity] || 0))
              .slice(0, maxIssuesPerProject);
            return { ...project, openIssues };
          } catch (err) {
            return { ...project, openIssues: [], issuesError: err.message };
          }
        }),
      );

      return jsonResult({
        org: resolvedOrg,
        query: query.trim(),
        projectCount: detailedProjects.length,
        totals,
        projects: detailedProjects,
      });
    }),
  );

  return server;
}

/**
 * Registers a stateless Streamable HTTP MCP endpoint (`/mcp/snyk`) on an Express app.
 * @param {import('express').Express} app
 * @param {{ snykClient?: SnykClient, config?: object }} [dependencies]
 */
export function registerSnykMcpHttpRoute(app, dependencies = {}) {
  app.post('/mcp/snyk', async (req, res) => {
    const server = createSnykMcpServer(dependencies);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: error?.message || 'Internal Snyk MCP server error' },
          id: null,
        });
      }
    }
  });

  app.get('/mcp/snyk', (req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. Use POST /mcp/snyk for stateless Streamable HTTP MCP requests.' },
      id: null,
    });
  });

  app.delete('/mcp/snyk', (req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  });
}
