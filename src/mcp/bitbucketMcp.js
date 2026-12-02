import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { getBitbucketConfig } from '../bitbucketConfig.js';
import { BitbucketClient } from '../bitbucketClient.js';
import { BitbucketReleaseService } from '../bitbucketReleaseService.js';
import { indexPipelinesByPullRequestId, mapPullRequest } from '../pullRequestStatus.js';

/**
 * Stderr-only logger so MCP stdio JSON-RPC framing on stdout is never corrupted.
 */
const stderrLogger = {
  info(message, details) {
    process.stderr.write(`[tool-bitbucket] INFO ${message}${details ? ` ${JSON.stringify(details)}` : ''}\n`);
  },
  warn(message, details) {
    process.stderr.write(`[tool-bitbucket] WARN ${message}${details ? ` ${JSON.stringify(details)}` : ''}\n`);
  },
  error(message, details) {
    process.stderr.write(`[tool-bitbucket] ERROR ${message}${details ? ` ${JSON.stringify(details)}` : ''}\n`);
  },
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

function textResult(text) {
  return {
    content: [
      {
        type: 'text',
        text,
      },
    ],
  };
}

/**
 * Creates a configured Bitbucket Cloud MCP server exposing read and write actions.
 * Credentials are resolved lazily per call so `tools/list` always succeeds even if `.env` is not yet configured.
 *
 * @param {{ bitbucketClient?: BitbucketClient, config?: object, logger?: object }} [dependencies]
 * @returns {McpServer}
 */
export function createBitbucketMcpServer(dependencies = {}) {
  const server = new McpServer({
    name: 'tool-bitbucket',
    version: '1.0.0',
  });
  const logger = dependencies.logger || stderrLogger;

  function resolveRuntime() {
    if (dependencies.bitbucketClient) {
      const cfg = dependencies.config || {
        configured: true,
        workspace: 'my-workspace',
        repositories: [],
        users: [],
        refreshIntervalMs: 30000,
        cacheTtlMs: 60000,
      };
      return { client: dependencies.bitbucketClient, config: cfg };
    }
    const config = dependencies.config || getBitbucketConfig();
    if (!config.configured) {
      throw new Error(config.configurationError || 'Bitbucket is not configured. Check BITBUCKET_EMAIL and BITBUCKET_API_TOKEN in .env.');
    }
    const client = new BitbucketClient({
      email: config.email,
      apiToken: config.apiToken,
      logger,
    });
    return { client, config };
  }

  function resolveWorkspace(config, workspace) {
    return (workspace && workspace.trim()) || config.workspace;
  }

  // 1. Show configured workspace and watched repositories
  server.registerTool(
    'bitbucket_config',
    {
      title: 'Bitbucket Configuration',
      description: 'Return the configured Bitbucket workspace, watched repository slugs, and watched users (without secrets).',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safeTool(async () => {
      const config = dependencies.config || getBitbucketConfig();
      return jsonResult({
        configured: Boolean(config.configured ?? true),
        workspace: config.workspace || '',
        repositories: config.repositories || [],
        users: config.users || [],
        configurationError: config.configurationError || null,
      });
    }),
  );

  // 2. List repositories
  server.registerTool(
    'bitbucket_list_repositories',
    {
      title: 'List Bitbucket Repositories',
      description: 'List watched repositories (default) or search all repositories in the Bitbucket workspace.',
      inputSchema: {
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
        query: z.string().optional().describe('Optional name/slug filter'),
        includeAllWorkspace: z.boolean().default(false).describe('If true, queries Bitbucket API for all workspace repos instead of only watched REPOSITORIES'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ workspace, query, includeAllWorkspace }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);

      if (!includeAllWorkspace) {
        const needle = (query || '').trim().toLowerCase();
        const repos = (config.repositories || [])
          .filter((slug) => !needle || slug.toLowerCase().includes(needle))
          .map((slug) => ({
            slug,
            workspace: ws,
            htmlUrl: `https://bitbucket.org/${ws}/${slug}`,
          }));
        return jsonResult({
          workspace: ws,
          scope: 'watched',
          totalReturned: repos.length,
          repositories: repos,
        });
      }

      const page = await client.listRepositories({ workspace: ws, query, maxPages: 2 });
      const repos = (page.values || []).map((repo) => ({
        slug: repo.slug,
        name: repo.name,
        fullName: repo.full_name,
        mainBranch: repo.mainbranch?.name || null,
        updatedOn: repo.updated_on || null,
        isPrivate: Boolean(repo.is_private),
        htmlUrl: repo.links?.html?.href || `https://bitbucket.org/${ws}/${repo.slug}`,
      }));
      return jsonResult({
        workspace: ws,
        scope: 'workspace',
        totalReturned: repos.length,
        truncated: Boolean(page.truncated),
        repositories: repos,
      });
    }),
  );

  // 3. List pull requests
  server.registerTool(
    'bitbucket_list_pull_requests',
    {
      title: 'List Bitbucket Pull Requests',
      description: 'List pull requests for a specific repository or across all watched repositories, including review approval state and latest pipeline status.',
      inputSchema: {
        repository: z.string().optional().describe('Repository slug (omit to query all watched repositories)'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
        state: z.enum(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']).default('OPEN').describe('Pull request state'),
        includeDrafts: z.boolean().default(true).describe('Include draft pull requests when state is OPEN'),
        author: z.string().optional().describe('Optional case-insensitive substring filter on author display name'),
        maxResultsPerRepo: z.number().int().min(1).max(50).default(25).describe('Max PRs returned per repository'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, workspace, state, includeDrafts, author, maxResultsPerRepo }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const slugs = repository ? [repository.trim()] : (config.repositories || []);
      if (slugs.length === 0) {
        throw new Error('Specify a repository slug or configure REPOSITORIES in .env.');
      }

      const authorNeedle = (author || '').trim().toLowerCase();
      const results = await Promise.all(
        slugs.map(async (repositorySlug) => {
          try {
            const [prPage, pipelinePage] = await Promise.all([
              client.listPullRequests({ workspace: ws, repositorySlug, state, maxPages: 1 }),
              client.listPipelines({ workspace: ws, repositorySlug }).catch(() => ({ values: [] })),
            ]);
            const pipelineByPullRequestId = indexPipelinesByPullRequestId(pipelinePage.values || []);
            let mapped = (prPage.values || []).map((raw) =>
              mapPullRequest(raw, { workspace: ws, repositorySlug, pipelineByPullRequestId }),
            );
            if (!includeDrafts) {
              mapped = mapped.filter((pr) => !pr.draft);
            }
            if (authorNeedle) {
              mapped = mapped.filter((pr) => (pr.author?.displayName || '').toLowerCase().includes(authorNeedle));
            }
            return {
              repository: repositorySlug,
              error: null,
              pullRequests: mapped.slice(0, maxResultsPerRepo).map((pr) => ({
                id: pr.id,
                title: pr.title,
                state: pr.state,
                draft: pr.draft,
                author: pr.author?.displayName || 'Unknown',
                sourceBranch: pr.sourceBranch,
                destinationBranch: pr.destinationBranch,
                createdOn: pr.createdOn,
                updatedOn: pr.updatedOn,
                reviewState: pr.review?.overall || 'no_reviewers',
                approvedCount: pr.review?.approvedCount || 0,
                reviewerCount: pr.review?.reviewerCount || 0,
                buildState: pr.build?.overall || 'NONE',
                commentCount: pr.commentCount,
                taskCount: pr.taskCount,
                htmlUrl: pr.htmlUrl,
              })),
            };
          } catch (err) {
            return { repository: repositorySlug, error: err.message, pullRequests: [] };
          }
        }),
      );

      const totalPullRequests = results.reduce((sum, r) => sum + r.pullRequests.length, 0);
      return jsonResult({
        workspace: ws,
        state,
        totalPullRequests,
        repositories: results,
      });
    }),
  );

  // 4. Get pull request details
  server.registerTool(
    'bitbucket_get_pull_request',
    {
      title: 'Get Bitbucket Pull Request',
      description: 'Fetch full details of a pull request: description, branches, reviewers & approval status, merge conflicts, diffstat summary, and links.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug, e.g. my-backend'),
        pullRequestId: z.number().int().positive().describe('Pull request numeric ID'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, pullRequestId, workspace }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      const raw = await client.getPullRequest(ws, repoSlug, pullRequestId);
      if (!raw) {
        throw new Error(`Pull request #${pullRequestId} in "${repoSlug}" was not found or could not be loaded.`);
      }

      const [conflicts, diffstat] = await Promise.all([
        typeof client.getPullRequestConflicts === 'function'
          ? client.getPullRequestConflicts(ws, repoSlug, pullRequestId)
          : Promise.resolve({ hasConflict: false, conflictCount: 0, conflictingFiles: [] }),
        typeof client.getPullRequestDiffstat === 'function'
          ? client.getPullRequestDiffstat(ws, repoSlug, pullRequestId)
          : Promise.resolve({ linesAdded: 0, linesRemoved: 0 }),
      ]);

      const mapped = mapPullRequest(raw, {
        workspace: ws,
        repositorySlug: repoSlug,
        conflictByPullRequestId: new Map([[raw.id, conflicts]]),
      });

      return jsonResult({
        ...mapped,
        description: raw.description || raw.summary?.raw || '',
        closeSourceBranch: Boolean(raw.close_source_branch),
        linesAdded: diffstat.linesAdded,
        linesRemoved: diffstat.linesRemoved,
      });
    }),
  );

  // 5. Get PR diff / diffstat
  server.registerTool(
    'bitbucket_get_pr_diff',
    {
      title: 'Get Pull Request Diff',
      description: 'Fetch the unified git diff and per-file diffstat of a Bitbucket pull request for code review.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        pullRequestId: z.number().int().positive().describe('Pull request numeric ID'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
        statOnly: z.boolean().default(false).describe('If true, returns only the per-file diffstat without the raw unified diff'),
        maxChars: z.number().int().min(1000).max(200000).default(40000).describe('Truncate unified diff after this many characters'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, pullRequestId, workspace, statOnly, maxChars }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      if (statOnly) {
        const stat = await client.getPullRequestDiffstatDetailed(ws, repoSlug, pullRequestId);
        return jsonResult({
          workspace: ws,
          repository: repoSlug,
          pullRequestId,
          ...stat,
        });
      }

      const [stat, rawDiff] = await Promise.all([
        client.getPullRequestDiffstatDetailed(ws, repoSlug, pullRequestId).catch(() => null),
        client.getPullRequestDiff(ws, repoSlug, pullRequestId),
      ]);

      const truncated = rawDiff.length > maxChars;
      const diff = truncated
        ? `${rawDiff.slice(0, maxChars)}\n\n... [diff truncated at ${maxChars} of ${rawDiff.length} chars; use statOnly=true or increase maxChars]`
        : rawDiff;

      const header = stat
        ? `Files changed: ${stat.files.length} (+${stat.linesAdded} / -${stat.linesRemoved})\n`
          + stat.files.map((f) => `  [${f.status}] ${f.newPath || f.oldPath} (+${f.linesAdded}/-${f.linesRemoved})`).join('\n')
          + '\n\n'
        : '';

      return textResult(`${header}${diff}`);
    }),
  );

  // 6. Get PR comments
  server.registerTool(
    'bitbucket_get_pr_comments',
    {
      title: 'Get Pull Request Comments',
      description: 'List comments on a Bitbucket pull request, including inline file/line locations and parent thread IDs.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        pullRequestId: z.number().int().positive().describe('Pull request numeric ID'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
        includeDeleted: z.boolean().default(false).describe('Include deleted comments'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, pullRequestId, workspace, includeDeleted }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      const page = await client.listPullRequestComments(ws, repoSlug, pullRequestId);
      const comments = (page.values || [])
        .filter((c) => includeDeleted || !c.deleted)
        .map((c) => ({
          id: c.id,
          parentId: c.parent?.id || null,
          author: c.user?.display_name || 'Unknown',
          createdOn: c.created_on || null,
          updatedOn: c.updated_on || null,
          deleted: Boolean(c.deleted),
          resolved: Boolean(c.resolution),
          inline: c.inline ? { path: c.inline.path, from: c.inline.from ?? null, to: c.inline.to ?? null } : null,
          content: c.content?.raw || '',
        }));

      return jsonResult({
        workspace: ws,
        repository: repoSlug,
        pullRequestId,
        totalReturned: comments.length,
        comments,
      });
    }),
  );

  // 7. List branches
  server.registerTool(
    'bitbucket_list_branches',
    {
      title: 'List Bitbucket Branches',
      description: 'List branches in a Bitbucket repository, optionally filtered by substring (e.g. "release/", "feature/").',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
        query: z.string().optional().describe('Optional branch name substring filter'),
        limit: z.number().int().min(1).max(100).default(30).describe('Maximum branches to return'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, workspace, query, limit }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      const page = await client.listBranches({ workspace: ws, repositorySlug: repoSlug, query, maxPages: 1 });
      const branches = (page.values || []).slice(0, limit).map((b) => ({
        name: b.name,
        commitHash: b.target?.hash?.slice(0, 12) || '',
        commitDate: b.target?.date || null,
        author: b.target?.author?.user?.display_name || b.target?.author?.raw || 'Unknown',
        message: String(b.target?.message || '').split('\n')[0],
        htmlUrl: b.links?.html?.href || `https://bitbucket.org/${ws}/${repoSlug}/branch/${b.name}`,
      }));

      return jsonResult({
        workspace: ws,
        repository: repoSlug,
        totalReturned: branches.length,
        truncated: Boolean(page.truncated),
        branches,
      });
    }),
  );

  // 8. List commits
  server.registerTool(
    'bitbucket_list_commits',
    {
      title: 'List Bitbucket Commits',
      description: 'List recent commits in a Bitbucket repository or on a specific branch.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        branch: z.string().optional().describe('Optional branch name or commit ref'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
        limit: z.number().int().min(1).max(100).default(25).describe('Maximum commits to return'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, branch, workspace, limit }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      const page = await client.listCommits({ workspace: ws, repositorySlug: repoSlug, branch, maxPages: 1 });
      const commits = (page.values || []).slice(0, limit).map((c) => ({
        hash: c.hash,
        shortHash: c.hash ? c.hash.slice(0, 8) : '',
        date: c.date || null,
        author: c.author?.user?.display_name || c.author?.raw || 'Unknown',
        message: String(c.message || '').trim(),
        htmlUrl: c.links?.html?.href || `https://bitbucket.org/${ws}/${repoSlug}/commits/${c.hash}`,
      }));

      return jsonResult({
        workspace: ws,
        repository: repoSlug,
        branch: branch || 'default',
        totalReturned: commits.length,
        commits,
      });
    }),
  );

  // 9. List pipelines
  server.registerTool(
    'bitbucket_list_pipelines',
    {
      title: 'List Bitbucket Pipelines',
      description: 'List recent Bitbucket Pipelines runs for a repository with status, result, branch/PR target, and UUID.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
        branch: z.string().optional().describe('Optional filter by ref_name / branch name'),
        limit: z.number().int().min(1).max(50).default(15).describe('Maximum pipelines to return'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, workspace, branch, limit }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      const page = await client.listPipelines({ workspace: ws, repositorySlug: repoSlug });
      let values = page.values || [];
      if (branch && branch.trim()) {
        const needle = branch.trim().toLowerCase();
        values = values.filter((p) => (p.target?.ref_name || '').toLowerCase().includes(needle));
      }

      const pipelines = values.slice(0, limit).map((p) => ({
        buildNumber: p.build_number,
        uuid: p.uuid,
        state: p.state?.name || 'UNKNOWN',
        result: p.state?.result?.name || null,
        refName: p.target?.ref_name || null,
        pullRequestId: p.target?.pullrequest?.id || null,
        commitHash: p.target?.commit?.hash?.slice(0, 8) || null,
        createdOn: p.created_on || null,
        completedOn: p.completed_on || null,
        durationSeconds: p.duration_in_seconds ?? null,
        htmlUrl: `https://bitbucket.org/${ws}/${repoSlug}/pipelines/results/${p.build_number}`,
      }));

      return jsonResult({
        workspace: ws,
        repository: repoSlug,
        totalReturned: pipelines.length,
        pipelines,
      });
    }),
  );

  // 10. Get pipeline steps and logs
  server.registerTool(
    'bitbucket_get_pipeline_logs',
    {
      title: 'Get Bitbucket Pipeline Logs',
      description: 'Inspect pipeline steps and fetch raw logs (e.g. to diagnose a failed CI build). Provide pipelineUuid, buildNumber, or omit both to inspect the newest pipeline.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
        pipelineUuid: z.string().optional().describe('Pipeline UUID (from bitbucket_list_pipelines)'),
        buildNumber: z.number().int().positive().optional().describe('Pipeline build number to resolve automatically'),
        onlyFailedSteps: z.boolean().default(true).describe('When true, only fetch full logs for failed/stopped steps (or all steps if none failed)'),
        maxCharsPerStep: z.number().int().min(500).max(50000).default(12000).describe('Tail characters to keep per step log'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, workspace, pipelineUuid, buildNumber, onlyFailedSteps, maxCharsPerStep }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      let targetUuid = pipelineUuid;
      let resolvedBuildNumber = buildNumber || null;

      if (!targetUuid) {
        const page = await client.listPipelines({ workspace: ws, repositorySlug: repoSlug });
        const values = page.values || [];
        const match = buildNumber
          ? values.find((p) => Number(p.build_number) === Number(buildNumber))
          : values[0];
        if (!match) {
          throw new Error(`Could not find pipeline${buildNumber ? ` #${buildNumber}` : ''} in "${repoSlug}".`);
        }
        targetUuid = match.uuid;
        resolvedBuildNumber = match.build_number;
      }

      const stepsPage = await client.listPipelineSteps(ws, repoSlug, targetUuid);
      const steps = stepsPage.values || [];
      const failedSteps = steps.filter((s) => ['FAILED', 'ERROR', 'STOPPED'].includes(s.state?.result?.name));
      const stepsToReadLogs = onlyFailedSteps && failedSteps.length > 0 ? failedSteps : steps;
      const logUuids = new Set(stepsToReadLogs.map((s) => s.uuid));

      const stepSummaries = await Promise.all(
        steps.map(async (step) => {
          let logTail = null;
          if (logUuids.has(step.uuid)) {
            try {
              const rawLog = await client.getPipelineStepLog(ws, repoSlug, targetUuid, step.uuid);
              logTail = rawLog.length > maxCharsPerStep
                ? `... [showing last ${maxCharsPerStep} of ${rawLog.length} chars]\n${rawLog.slice(-maxCharsPerStep)}`
                : rawLog;
            } catch (err) {
              logTail = `[Could not load step log: ${err.message}]`;
            }
          }
          return {
            uuid: step.uuid,
            name: step.name || 'Unnamed step',
            state: step.state?.name || 'UNKNOWN',
            result: step.state?.result?.name || null,
            durationSeconds: step.duration_in_seconds ?? null,
            log: logTail,
          };
        }),
      );

      return jsonResult({
        workspace: ws,
        repository: repoSlug,
        buildNumber: resolvedBuildNumber,
        pipelineUuid: targetUuid,
        steps: stepSummaries,
      });
    }),
  );

  // 11. Get releases (release/vX.X.X minor tracking)
  server.registerTool(
    'bitbucket_get_releases',
    {
      title: 'Get Release Branches (release/vX.X.X)',
      description: 'Track the last N minor release branches (release/vX.X.X) per repository with creation (cut) date and last update date.',
      inputSchema: {
        repository: z.string().optional().describe('Optional repository slug (omit for all watched repositories)'),
        minorLimit: z.number().int().min(1).max(10).default(2).describe('Number of recent minor versions per repository (default: 2)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, minorLimit }) => {
      const { client, config } = resolveRuntime();
      const repoList = repository ? [repository.trim()] : (config.repositories || []);
      const releaseService = new BitbucketReleaseService({
        client,
        config: { ...config, repositories: repoList },
        logger,
      });
      const board = await releaseService.getReleasesBoard({
        repositorySlug: repository ? repository.trim() : null,
        minorLimit,
      });
      return jsonResult(board);
    }),
  );

  // 12. Read file content from repository
  server.registerTool(
    'bitbucket_get_file',
    {
      title: 'Get Bitbucket File Content',
      description: 'Read a file from a Bitbucket repository at a given branch, tag, or commit hash.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        filePath: z.string().min(1).describe('Path to the file inside the repository, e.g. package.json or src/index.js'),
        ref: z.string().default('main').describe('Branch name, tag, or commit hash (default: main)'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
        maxChars: z.number().int().min(500).max(200000).default(50000).describe('Maximum characters to return'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, filePath, ref, workspace, maxChars }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const content = await client.getFileContent(ws, repository.trim(), ref.trim(), filePath.trim());
      if (content.length > maxChars) {
        return textResult(`${content.slice(0, maxChars)}\n\n... [truncated at ${maxChars} of ${content.length} chars]`);
      }
      return textResult(content);
    }),
  );

  // 13. Create pull request
  server.registerTool(
    'bitbucket_create_pull_request',
    {
      title: 'Create Bitbucket Pull Request',
      description: 'Open a new pull request in a Bitbucket repository. Requires write:pullrequest:bitbucket scope on BITBUCKET_API_TOKEN.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        title: z.string().min(1).describe('Pull request title'),
        sourceBranch: z.string().min(1).describe('Source branch name'),
        destinationBranch: z.string().optional().describe('Destination branch name (defaults to repository main branch)'),
        description: z.string().optional().describe('Pull request description (Markdown)'),
        closeSourceBranch: z.boolean().default(false).describe('Close source branch upon merge'),
        draft: z.boolean().default(false).describe('Create as a draft pull request'),
        reviewerAccountIds: z.array(z.string()).optional().describe('Optional list of Atlassian account_ids to assign as reviewers'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    safeTool(async ({ repository, title, sourceBranch, destinationBranch, description, closeSourceBranch, draft, reviewerAccountIds, workspace }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();
      const reviewers = Array.isArray(reviewerAccountIds)
        ? reviewerAccountIds.map((id) => ({ account_id: id }))
        : undefined;

      const created = await client.createPullRequest(ws, repoSlug, {
        title,
        sourceBranch,
        destinationBranch,
        description,
        closeSourceBranch,
        draft,
        reviewers,
      });

      return jsonResult({
        created: true,
        id: created?.id,
        title: created?.title,
        state: created?.state,
        sourceBranch: created?.source?.branch?.name || sourceBranch,
        destinationBranch: created?.destination?.branch?.name || destinationBranch || null,
        htmlUrl: created?.links?.html?.href || `https://bitbucket.org/${ws}/${repoSlug}/pull-requests/${created?.id}`,
      });
    }),
  );

  // 14. Update pull request
  server.registerTool(
    'bitbucket_update_pull_request',
    {
      title: 'Update Bitbucket Pull Request',
      description: 'Update the title, description, destination branch, or draft state of an existing Bitbucket pull request.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        pullRequestId: z.number().int().positive().describe('Pull request numeric ID'),
        title: z.string().optional().describe('Updated PR title'),
        description: z.string().optional().describe('Updated PR description'),
        destinationBranch: z.string().optional().describe('Updated destination branch name'),
        closeSourceBranch: z.boolean().optional().describe('Whether to close the source branch upon merge'),
        draft: z.boolean().optional().describe('Set draft state'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, pullRequestId, workspace, ...updates }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();
      const updated = await client.updatePullRequest(ws, repoSlug, pullRequestId, updates);
      return jsonResult({
        updated: true,
        id: updated?.id ?? pullRequestId,
        title: updated?.title || updates.title || null,
        state: updated?.state || null,
        htmlUrl: updated?.links?.html?.href || `https://bitbucket.org/${ws}/${repoSlug}/pull-requests/${pullRequestId}`,
      });
    }),
  );

  // 15. Add comment to pull request (general, reply, or inline)
  server.registerTool(
    'bitbucket_add_pr_comment',
    {
      title: 'Add Pull Request Comment',
      description: 'Post a comment on a Bitbucket pull request. Supports general comments, replies (via parentId), and inline code review comments (via filePath and toLine/fromLine).',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        pullRequestId: z.number().int().positive().describe('Pull request numeric ID'),
        content: z.string().min(1).describe('Comment content in Markdown'),
        parentId: z.number().int().positive().optional().describe('Optional parent comment ID to reply to'),
        filePath: z.string().optional().describe('Optional file path for an inline code comment'),
        toLine: z.number().int().positive().optional().describe('Line number in the new version of the file (for inline comments)'),
        fromLine: z.number().int().positive().optional().describe('Line number in the old version of the file (for inline comments on deleted lines)'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    safeTool(async ({ repository, pullRequestId, content, parentId, filePath, toLine, fromLine, workspace }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      const inline = filePath ? { path: filePath, to: toLine, from: fromLine } : undefined;
      const comment = await client.addPullRequestComment(ws, repoSlug, pullRequestId, {
        content,
        parentId,
        inline,
      });

      return jsonResult({
        added: true,
        commentId: comment?.id || null,
        pullRequestId,
        repository: repoSlug,
        inline: comment?.inline || inline || null,
        htmlUrl: comment?.links?.html?.href || `https://bitbucket.org/${ws}/${repoSlug}/pull-requests/${pullRequestId}`,
      });
    }),
  );

  // 16. Review pull request (approve / unapprove / request_changes)
  server.registerTool(
    'bitbucket_review_pull_request',
    {
      title: 'Review Bitbucket Pull Request',
      description: 'Submit a review action on a Bitbucket pull request: approve, unapprove, or request_changes.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        pullRequestId: z.number().int().positive().describe('Pull request numeric ID'),
        action: z.enum(['approve', 'unapprove', 'request_changes']).describe('Review decision'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, pullRequestId, action, workspace }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      if (action === 'approve') {
        await client.approvePullRequest(ws, repoSlug, pullRequestId);
      } else if (action === 'unapprove') {
        await client.unapprovePullRequest(ws, repoSlug, pullRequestId);
      } else {
        await client.requestChangesPullRequest(ws, repoSlug, pullRequestId);
      }

      return jsonResult({
        reviewed: true,
        action,
        repository: repoSlug,
        pullRequestId,
        htmlUrl: `https://bitbucket.org/${ws}/${repoSlug}/pull-requests/${pullRequestId}`,
      });
    }),
  );

  // 17. Merge pull request
  server.registerTool(
    'bitbucket_merge_pull_request',
    {
      title: 'Merge Bitbucket Pull Request',
      description: 'Merge an open Bitbucket pull request.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        pullRequestId: z.number().int().positive().describe('Pull request numeric ID'),
        mergeStrategy: z.enum(['merge_commit', 'squash', 'fast_forward']).optional().describe('Optional merge strategy'),
        message: z.string().optional().describe('Optional merge commit message'),
        closeSourceBranch: z.boolean().optional().describe('Close source branch after merging'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, pullRequestId, mergeStrategy, message, closeSourceBranch, workspace }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      const merged = await client.mergePullRequest(ws, repoSlug, pullRequestId, {
        mergeStrategy,
        message,
        closeSourceBranch,
      });

      return jsonResult({
        merged: true,
        id: merged?.id ?? pullRequestId,
        state: merged?.state || 'MERGED',
        mergeCommitHash: merged?.merge_commit?.hash || null,
        htmlUrl: merged?.links?.html?.href || `https://bitbucket.org/${ws}/${repoSlug}/pull-requests/${pullRequestId}`,
      });
    }),
  );

  // 18. Decline pull request
  server.registerTool(
    'bitbucket_decline_pull_request',
    {
      title: 'Decline Bitbucket Pull Request',
      description: 'Decline an open Bitbucket pull request.',
      inputSchema: {
        repository: z.string().min(1).describe('Repository slug'),
        pullRequestId: z.number().int().positive().describe('Pull request numeric ID'),
        workspace: z.string().optional().describe('Bitbucket workspace slug (defaults to BITBUCKET_WORKSPACE)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    safeTool(async ({ repository, pullRequestId, workspace }) => {
      const { client, config } = resolveRuntime();
      const ws = resolveWorkspace(config, workspace);
      const repoSlug = repository.trim();

      const declined = await client.declinePullRequest(ws, repoSlug, pullRequestId);
      return jsonResult({
        declined: true,
        id: declined?.id ?? pullRequestId,
        state: declined?.state || 'DECLINED',
        htmlUrl: declined?.links?.html?.href || `https://bitbucket.org/${ws}/${repoSlug}/pull-requests/${pullRequestId}`,
      });
    }),
  );

  return server;
}

/**
 * Registers a stateless Streamable HTTP MCP endpoint (`/mcp/bitbucket`) on an Express app.
 * @param {import('express').Express} app
 * @param {{ bitbucketClient?: BitbucketClient, config?: object }} [dependencies]
 */
export function registerBitbucketMcpHttpRoute(app, dependencies = {}) {
  app.post('/mcp/bitbucket', async (req, res) => {
    const server = createBitbucketMcpServer(dependencies);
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
          error: { code: -32603, message: error?.message || 'Internal Bitbucket MCP server error' },
          id: null,
        });
      }
    }
  });

  app.get('/mcp/bitbucket', (req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. Use POST /mcp/bitbucket for stateless Streamable HTTP MCP requests.' },
      id: null,
    });
  });

  app.delete('/mcp/bitbucket', (req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  });
}
