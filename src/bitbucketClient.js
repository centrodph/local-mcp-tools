import { BITBUCKET_API_ROOT, BITBUCKET_MAX_PAGES, BITBUCKET_PAGE_LENGTH, BITBUCKET_REQUEST_TIMEOUT_MS } from './bitbucketConstants.js';
import { BitbucketRequestError, createBitbucketHttpError } from './bitbucketErrors.js';
import { createLogger } from './logger.js';

const defaultLogger = createLogger('bitbucket-client');

/**
 * Thin client for the Bitbucket Cloud REST endpoints the status board needs.
 * Pull request rows come from the pullrequests collection. Build state comes
 * from the recent pipelines collection so a repository costs two requests
 * instead of one request per pull request.
 */
export class BitbucketClient {
  /**
   * @param {{ email: string, apiToken: string, logger?: { info: Function, warn: Function, error: Function }, fetchImpl?: typeof fetch, timeoutMs?: number }} options
   */
  constructor(options) {
    if (!options.email || !options.apiToken) {
      throw new BitbucketRequestError('Bitbucket credentials are missing.', { statusCode: 503 });
    }

    this.logger = options.logger || defaultLogger;
    this.fetchImpl = options.fetchImpl || fetch;
    this.timeoutMs = options.timeoutMs || BITBUCKET_REQUEST_TIMEOUT_MS;
    // Basic auth is the form Atlassian API tokens use against Bitbucket Cloud.
    this.authorizationHeader = `Basic ${Buffer.from(`${options.email}:${options.apiToken}`).toString('base64')}`;
  }

  /**
   * @param {{ workspace: string, repositorySlug: string, state?: string, states?: string[], maxPages?: number, stopPredicate?: Function }} query
   * @returns {Promise<{ values: object[], truncated: boolean }>}
   */
  async listPullRequests(query) {
    const parameters = new URLSearchParams({
      pagelen: String(BITBUCKET_PAGE_LENGTH),
      sort: '-updated_on',
    });
    // Bitbucket Cloud list endpoint omits participants and reviewers unless explicitly requested in fields!
    if (query.fields) {
      parameters.set('fields', query.fields);
    } else {
      parameters.set('fields', '+values.participants,+values.reviewers');
    }
    if (Array.isArray(query.states)) {
      for (const state of query.states) {
        parameters.append('state', state);
      }
    } else if (query.state) {
      parameters.set('state', query.state);
    }

    const path = `/repositories/${encodeURIComponent(query.workspace)}/${encodeURIComponent(query.repositorySlug)}/pullrequests?${parameters}`;
    return this.collectPages(path, {
      repositorySlug: query.repositorySlug,
      maxPages: query.maxPages || BITBUCKET_MAX_PAGES,
      stopPredicate: query.stopPredicate,
    });
  }

  /**
   * Fetches full details for a single pull request (which always includes reviewers and participants).
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {number|string} pullRequestId
   * @returns {Promise<object|null>}
   */
  async getPullRequest(workspace, repositorySlug, pullRequestId) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}`;
    try {
      return await this.getJson(`${BITBUCKET_API_ROOT}${path}`, repositorySlug);
    } catch (error) {
      this.logger.warn('Could not load pull request details', {
        repositorySlug,
        pullRequestId,
        statusCode: error.statusCode || null,
        message: error.message,
      });
      return null;
    }
  }

  /**
   * Lists commits for a repository (optionally scoped to a branch or commit ref).
   * @param {{ workspace: string, repositorySlug: string, branch?: string, maxPages?: number, stopPredicate?: (values: object[]) => boolean }} query
   * @returns {Promise<{ values: object[], truncated: boolean }>}
   */
  async listCommits(query) {
    const parameters = new URLSearchParams({
      pagelen: '100',
    });
    const branchSegment = query.branch
      ? `/${query.branch.split('/').map(encodeURIComponent).join('/')}`
      : '';
    const path = `/repositories/${encodeURIComponent(query.workspace)}/${encodeURIComponent(query.repositorySlug)}/commits${branchSegment}?${parameters}`;
    return this.collectPages(path, {
      repositorySlug: query.repositorySlug,
      maxPages: query.maxPages || 2,
      stopPredicate: query.stopPredicate,
    });
  }

  /**
   * Fetches diffstat lines added and removed for a pull request.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {number|string} pullRequestId
   * @returns {Promise<{ linesAdded: number, linesRemoved: number }>}
   */
  async getPullRequestDiffstat(workspace, repositorySlug, pullRequestId) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/diffstat`;
    try {
      const res = await this.collectPages(path, {
        repositorySlug,
        maxPages: 2,
      });
      let linesAdded = 0;
      let linesRemoved = 0;
      for (const entry of res.values) {
        linesAdded += Number(entry.lines_added) || 0;
        linesRemoved += Number(entry.lines_removed) || 0;
      }
      return { linesAdded, linesRemoved };
    } catch (error) {
      this.logger.warn('Could not load PR diffstat', {
        repositorySlug,
        pullRequestId,
        message: error.message,
      });
      return { linesAdded: 0, linesRemoved: 0 };
    }
  }

  /**
   * Checks for merge conflicts in a pull request.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {number|string} pullRequestId
   * @returns {Promise<{ hasConflict: boolean, conflictCount: number, conflictingFiles: string[] }>}
   */
  async getPullRequestConflicts(workspace, repositorySlug, pullRequestId) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/conflicts`;
    try {
      const payload = await this.getJson(`${BITBUCKET_API_ROOT}${path}`, repositorySlug);
      const values = Array.isArray(payload?.values) ? payload.values : [];
      const conflictingFiles = values
        .map((entry) => entry?.path || entry?.escaped_path || entry?.name || '')
        .filter(Boolean);
      return {
        hasConflict: values.length > 0,
        conflictCount: values.length,
        conflictingFiles,
      };
    } catch (error) {
      if (error.statusCode === 409) {
        return { hasConflict: true, conflictCount: 1, conflictingFiles: [] };
      }
      this.logger.warn('Could not check PR conflicts', {
        repositorySlug,
        pullRequestId,
        statusCode: error.statusCode || null,
        message: error.message,
      });
      return { hasConflict: false, conflictCount: 0, conflictingFiles: [] };
    }
  }

  /**
   * Newest pipelines first, so the first match for a pull request is its latest run.
   * @param {{ workspace: string, repositorySlug: string }} query
   * @returns {Promise<{ values: object[], truncated: boolean }>}
   */
  async listPipelines(query) {
    const parameters = new URLSearchParams({
      pagelen: String(BITBUCKET_PAGE_LENGTH),
      sort: '-created_on',
    });
    const path = `/repositories/${encodeURIComponent(query.workspace)}/${encodeURIComponent(query.repositorySlug)}/pipelines/?${parameters}`;
    return this.collectPages(path, {
      repositorySlug: query.repositorySlug,
      maxPages: 1,
    });
  }

  /**
   * Lists release branches (`refs/branches` filtered by `name ~ "release/"`).
   * @param {{ workspace: string, repositorySlug: string, prefix?: string, maxPages?: number }} query
   * @returns {Promise<{ values: object[], truncated: boolean }>}
   */
  async listReleaseBranches(query) {
    const prefix = query.prefix || 'release/';
    const safePrefix = prefix.replace(/"/g, '');
    const parameters = new URLSearchParams({
      pagelen: '100',
      q: `name ~ "${safePrefix}"`,
    });
    const path = `/repositories/${encodeURIComponent(query.workspace)}/${encodeURIComponent(query.repositorySlug)}/refs/branches?${parameters}`;
    return this.collectPages(path, {
      repositorySlug: query.repositorySlug,
      maxPages: query.maxPages || 3,
    });
  }

  /**
   * Lists commits reachable from `include` (branch or commit) and not reachable from `excludes`.
   * Used to identify when a release branch diverged from `main` or a previous release branch.
   * @param {{ workspace: string, repositorySlug: string, include: string, excludes?: string[], maxPages?: number }} query
   * @returns {Promise<{ values: object[], truncated: boolean }>}
   */
  async listBranchCommits(query) {
    const parameters = new URLSearchParams({
      pagelen: '100',
      include: query.include,
    });
    for (const excludeRef of query.excludes || []) {
      if (excludeRef) {
        parameters.append('exclude', excludeRef);
      }
    }
    const path = `/repositories/${encodeURIComponent(query.workspace)}/${encodeURIComponent(query.repositorySlug)}/commits?${parameters}`;
    return this.collectPages(path, {
      repositorySlug: query.repositorySlug,
      maxPages: query.maxPages || 2,
    });
  }

  /**
   * Fetches metadata for a single commit by hash.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {string} commitHash
   * @returns {Promise<object|null>}
   */
  async getCommit(workspace, repositorySlug, commitHash) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/commit/${encodeURIComponent(commitHash)}`;
    try {
      return await this.getJson(`${BITBUCKET_API_ROOT}${path}`, repositorySlug);
    } catch (error) {
      this.logger.warn('Could not load commit details', {
        repositorySlug,
        commitHash,
        statusCode: error.statusCode || null,
        message: error.message,
      });
      return null;
    }
  }

  /**
   * Lists repositories in a workspace.
   * @param {{ workspace: string, query?: string, maxPages?: number }} query
   * @returns {Promise<{ values: object[], truncated: boolean }>}
   */
  async listRepositories(query) {
    const parameters = new URLSearchParams({
      pagelen: '50',
      sort: '-updated_on',
    });
    if (query.query && String(query.query).trim()) {
      const safe = String(query.query).trim().replace(/"/g, '');
      parameters.set('q', `name ~ "${safe}" OR slug ~ "${safe}"`);
    }
    const path = `/repositories/${encodeURIComponent(query.workspace)}?${parameters}`;
    return this.collectPages(path, {
      repositorySlug: query.workspace,
      maxPages: query.maxPages || 2,
    });
  }

  /**
   * Lists branches in a repository.
   * @param {{ workspace: string, repositorySlug: string, query?: string, sort?: string, maxPages?: number }} query
   * @returns {Promise<{ values: object[], truncated: boolean }>}
   */
  async listBranches(query) {
    const parameters = new URLSearchParams({
      pagelen: '100',
      sort: query.sort || '-target.date',
    });
    if (query.query && String(query.query).trim()) {
      const safe = String(query.query).trim().replace(/"/g, '');
      parameters.set('q', `name ~ "${safe}"`);
    }
    const path = `/repositories/${encodeURIComponent(query.workspace)}/${encodeURIComponent(query.repositorySlug)}/refs/branches?${parameters}`;
    return this.collectPages(path, {
      repositorySlug: query.repositorySlug,
      maxPages: query.maxPages || 2,
    });
  }

  /**
   * Fetches the raw unified diff text for a pull request.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {number|string} pullRequestId
   * @returns {Promise<string>}
   */
  async getPullRequestDiff(workspace, repositorySlug, pullRequestId) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/diff`;
    return this.requestText(`${BITBUCKET_API_ROOT}${path}`, {
      repositorySlug,
      accept: 'text/plain',
    });
  }

  /**
   * Fetches per-file diffstat entries for a pull request.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {number|string} pullRequestId
   * @returns {Promise<{ files: object[], linesAdded: number, linesRemoved: number, truncated: boolean }>}
   */
  async getPullRequestDiffstatDetailed(workspace, repositorySlug, pullRequestId) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/diffstat`;
    const res = await this.collectPages(path, {
      repositorySlug,
      maxPages: 3,
    });
    let linesAdded = 0;
    let linesRemoved = 0;
    const files = res.values.map((entry) => {
      const added = Number(entry.lines_added) || 0;
      const removed = Number(entry.lines_removed) || 0;
      linesAdded += added;
      linesRemoved += removed;
      return {
        status: entry.status || '',
        oldPath: entry.old?.path || null,
        newPath: entry.new?.path || null,
        linesAdded: added,
        linesRemoved: removed,
      };
    });
    return { files, linesAdded, linesRemoved, truncated: res.truncated };
  }

  /**
   * Lists comments on a pull request.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {number|string} pullRequestId
   * @param {{ maxPages?: number }} [options]
   * @returns {Promise<{ values: object[], truncated: boolean }>}
   */
  async listPullRequestComments(workspace, repositorySlug, pullRequestId, options = {}) {
    const parameters = new URLSearchParams({ pagelen: '50' });
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/comments?${parameters}`;
    return this.collectPages(path, {
      repositorySlug,
      maxPages: options.maxPages || 2,
    });
  }

  /**
   * Fetches steps for a Bitbucket Pipeline run.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {string} pipelineUuid
   * @returns {Promise<{ values: object[], truncated: boolean }>}
   */
  async listPipelineSteps(workspace, repositorySlug, pipelineUuid) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pipelines/${encodeURIComponent(pipelineUuid)}/steps/`;
    return this.collectPages(path, {
      repositorySlug,
      maxPages: 2,
    });
  }

  /**
   * Fetches raw text logs for a Bitbucket Pipeline step.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {string} pipelineUuid
   * @param {string} stepUuid
   * @returns {Promise<string>}
   */
  async getPipelineStepLog(workspace, repositorySlug, pipelineUuid, stepUuid) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pipelines/${encodeURIComponent(pipelineUuid)}/steps/${encodeURIComponent(stepUuid)}/log`;
    return this.requestText(`${BITBUCKET_API_ROOT}${path}`, {
      repositorySlug,
      accept: 'application/octet-stream, text/plain, */*',
    });
  }

  /**
   * Reads a file from a repository at a given ref (branch name, tag, or commit hash).
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {string} ref
   * @param {string} filePath
   * @returns {Promise<string>}
   */
  async getFileContent(workspace, repositorySlug, ref, filePath) {
    const encodedRef = encodeURIComponent(ref);
    const encodedFilePath = String(filePath || '')
      .replace(/^\/+/, '')
      .split('/')
      .map(encodeURIComponent)
      .join('/');
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/src/${encodedRef}/${encodedFilePath}`;
    return this.requestText(`${BITBUCKET_API_ROOT}${path}`, {
      repositorySlug,
      accept: 'text/plain, */*',
    });
  }

  /**
   * Creates a new pull request.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {{ title: string, sourceBranch: string, destinationBranch?: string, description?: string, closeSourceBranch?: boolean, draft?: boolean, reviewers?: Array<{ uuid?: string, account_id?: string }> }} payload
   * @returns {Promise<object>}
   */
  async createPullRequest(workspace, repositorySlug, payload) {
    const body = {
      title: String(payload.title || '').trim(),
      source: { branch: { name: payload.sourceBranch } },
      close_source_branch: Boolean(payload.closeSourceBranch),
    };
    if (payload.destinationBranch) {
      body.destination = { branch: { name: payload.destinationBranch } };
    }
    if (payload.description !== undefined) {
      body.description = String(payload.description);
    }
    if (payload.draft !== undefined) {
      body.draft = Boolean(payload.draft);
    }
    if (Array.isArray(payload.reviewers) && payload.reviewers.length > 0) {
      body.reviewers = payload.reviewers;
    }

    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests`;
    return this.requestJson(`${BITBUCKET_API_ROOT}${path}`, {
      method: 'POST',
      repositorySlug,
      body,
    });
  }

  /**
   * Updates an existing pull request.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {number|string} pullRequestId
   * @param {{ title?: string, description?: string, destinationBranch?: string, closeSourceBranch?: boolean, draft?: boolean }} payload
   * @returns {Promise<object>}
   */
  async updatePullRequest(workspace, repositorySlug, pullRequestId, payload) {
    const body = {};
    if (payload.title !== undefined) body.title = String(payload.title).trim();
    if (payload.description !== undefined) body.description = String(payload.description);
    if (payload.destinationBranch !== undefined) {
      body.destination = { branch: { name: payload.destinationBranch } };
    }
    if (payload.closeSourceBranch !== undefined) {
      body.close_source_branch = Boolean(payload.closeSourceBranch);
    }
    if (payload.draft !== undefined) {
      body.draft = Boolean(payload.draft);
    }

    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}`;
    return this.requestJson(`${BITBUCKET_API_ROOT}${path}`, {
      method: 'PUT',
      repositorySlug,
      body,
    });
  }

  /**
   * Adds a general, reply, or inline comment to a pull request.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {number|string} pullRequestId
   * @param {{ content: string, parentId?: number, inline?: { path: string, from?: number, to?: number } }} payload
   * @returns {Promise<object>}
   */
  async addPullRequestComment(workspace, repositorySlug, pullRequestId, payload) {
    const body = {
      content: { raw: String(payload.content || '') },
    };
    if (payload.parentId !== undefined && payload.parentId !== null) {
      body.parent = { id: Number(payload.parentId) };
    }
    if (payload.inline?.path) {
      body.inline = { path: payload.inline.path };
      if (payload.inline.from !== undefined) body.inline.from = Number(payload.inline.from);
      if (payload.inline.to !== undefined) body.inline.to = Number(payload.inline.to);
    }

    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/comments`;
    return this.requestJson(`${BITBUCKET_API_ROOT}${path}`, {
      method: 'POST',
      repositorySlug,
      body,
    });
  }

  /**
   * Approves a pull request.
   */
  async approvePullRequest(workspace, repositorySlug, pullRequestId) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/approve`;
    return this.requestJson(`${BITBUCKET_API_ROOT}${path}`, {
      method: 'POST',
      repositorySlug,
    });
  }

  /**
   * Removes approval from a pull request.
   */
  async unapprovePullRequest(workspace, repositorySlug, pullRequestId) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/approve`;
    return this.requestJson(`${BITBUCKET_API_ROOT}${path}`, {
      method: 'DELETE',
      repositorySlug,
    });
  }

  /**
   * Requests changes on a pull request.
   */
  async requestChangesPullRequest(workspace, repositorySlug, pullRequestId) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/request-changes`;
    return this.requestJson(`${BITBUCKET_API_ROOT}${path}`, {
      method: 'POST',
      repositorySlug,
    });
  }

  /**
   * Declines a pull request.
   */
  async declinePullRequest(workspace, repositorySlug, pullRequestId) {
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/decline`;
    return this.requestJson(`${BITBUCKET_API_ROOT}${path}`, {
      method: 'POST',
      repositorySlug,
    });
  }

  /**
   * Merges a pull request.
   * @param {string} workspace
   * @param {string} repositorySlug
   * @param {number|string} pullRequestId
   * @param {{ message?: string, closeSourceBranch?: boolean, mergeStrategy?: string }} [options]
   */
  async mergePullRequest(workspace, repositorySlug, pullRequestId, options = {}) {
    const body = {};
    if (options.message) body.message = String(options.message);
    if (options.closeSourceBranch !== undefined) {
      body.close_source_branch = Boolean(options.closeSourceBranch);
    }
    if (options.mergeStrategy) {
      body.merge_strategy = options.mergeStrategy;
    }

    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repositorySlug)}/pullrequests/${encodeURIComponent(pullRequestId)}/merge`;
    return this.requestJson(`${BITBUCKET_API_ROOT}${path}`, {
      method: 'POST',
      repositorySlug,
      body: Object.keys(body).length > 0 ? body : undefined,
    });
  }

  /**
   * Follows Bitbucket `next` links, but only while they stay on the official API host.
   * @param {string} initialPath
   * @param {{ repositorySlug: string, maxPages: number }} options
   * @returns {Promise<{ values: object[], truncated: boolean }>}
   */
  async collectPages(initialPath, options) {
    const values = [];
    let nextUrl = `${BITBUCKET_API_ROOT}${initialPath}`;
    let pageCount = 0;
    let truncated = false;

    while (nextUrl && pageCount < options.maxPages) {
      // Never send the API token to a host Bitbucket did not own. A bad `next`
      // link stops the walk and keeps the pages already collected.
      if (!this.isBitbucketApiUrl(nextUrl)) {
        this.logger.error('Stopped pagination because the next URL left the Bitbucket API', {
          repositorySlug: options.repositorySlug,
        });
        truncated = true;
        break;
      }

      const payload = await this.getJson(nextUrl, options.repositorySlug);
      if (Array.isArray(payload.values)) {
        values.push(...payload.values);
        if (typeof options.stopPredicate === 'function' && options.stopPredicate(payload.values)) {
          break;
        }
      }
      pageCount += 1;
      nextUrl = typeof payload.next === 'string' ? payload.next : '';
    }

    if (nextUrl) {
      // Another page exists. Keep the board responsive instead of walking the whole history.
      truncated = true;
    }

    return { values, truncated };
  }

  /**
   * @param {string} url
   * @returns {boolean}
   */
  isBitbucketApiUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && parsed.hostname === 'api.bitbucket.org';
    } catch {
      return false;
    }
  }

  /**
   * @param {string} url
   * @param {string} repositorySlug
   * @returns {Promise<object>}
   */
  async getJson(url, repositorySlug) {
    return this.requestJson(url, { method: 'GET', repositorySlug });
  }

  /**
   * Performs an authenticated JSON request against the Bitbucket Cloud API.
   * Handles 204 No Content and empty response bodies cleanly.
   * @param {string} url
   * @param {{ method?: string, repositorySlug?: string, body?: object }} [options]
   * @returns {Promise<object|null>}
   */
  async requestJson(url, options = {}) {
    const method = options.method || 'GET';
    const repositorySlug = options.repositorySlug || '';
    const headers = {
      Authorization: this.authorizationHeader,
      Accept: 'application/json',
    };
    const fetchOptions = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify(options.body);
    }

    const response = await this.performFetch(url, fetchOptions, repositorySlug);
    if (response.status === 204) return null;

    try {
      return await this.readJsonBody(response);
    } catch (error) {
      if (error instanceof BitbucketRequestError) throw error;
      throw new BitbucketRequestError('Bitbucket returned a response that was not valid JSON.', {
        statusCode: 502,
        cause: error,
      });
    }
  }

  /**
   * Performs an authenticated request expecting plain text (diffs, file contents, pipeline logs).
   * @param {string} url
   * @param {{ repositorySlug?: string, accept?: string }} [options]
   * @returns {Promise<string>}
   */
  async requestText(url, options = {}) {
    const repositorySlug = options.repositorySlug || '';
    const response = await this.performFetch(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: this.authorizationHeader,
          Accept: options.accept || 'text/plain',
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      },
      repositorySlug,
    );
    if (response.status === 204) return '';
    return typeof response.text === 'function' ? response.text() : '';
  }

  /**
   * @param {string} url
   * @param {RequestInit} fetchOptions
   * @param {string} repositorySlug
   */
  async performFetch(url, fetchOptions, repositorySlug) {
    let response;
    try {
      response = await this.fetchImpl(url, fetchOptions);
    } catch (error) {
      if (error instanceof BitbucketRequestError) throw error;
      if (error.name === 'TimeoutError' || error.name === 'AbortError') {
        this.logger.error('Bitbucket request timed out', { repositorySlug, timeoutMs: this.timeoutMs });
        throw new BitbucketRequestError('Bitbucket did not respond before the timeout.', {
          statusCode: 504,
          cause: error,
        });
      }
      this.logger.error('Bitbucket network request failed', { repositorySlug, message: error.message });
      throw new BitbucketRequestError('Could not reach Bitbucket. Check the network connection.', {
        statusCode: 502,
        cause: error,
      });
    }

    if (!response.ok) {
      const bitbucketMessage = await this.readErrorMessage(response);
      this.logger.error('Bitbucket API returned an error', {
        repositorySlug,
        statusCode: response.status,
        message: bitbucketMessage,
      });
      throw createBitbucketHttpError(response.status, bitbucketMessage);
    }

    return response;
  }

  /**
   * @param {{ text?: Function, json?: Function }} response
   * @returns {Promise<object>}
   */
  async readJsonBody(response) {
    if (typeof response.json === 'function') {
      try {
        return await response.json();
      } catch {
        // Fallback to text parsing
      }
    }
    const text = typeof response.text === 'function' ? await response.text() : '';
    if (!text || !text.trim()) return {};
    return JSON.parse(text);
  }

  /**
   * @param {{ text?: Function }} response
   * @returns {Promise<string>}
   */
  async readErrorMessage(response) {
    if (typeof response.text !== 'function') {
      return 'Unknown Bitbucket error';
    }

    const body = await response.text();
    if (!body) return 'Unknown Bitbucket error';

    try {
      const parsed = JSON.parse(body);
      return parsed?.error?.message || parsed?.message || body.slice(0, 300);
    } catch {
      return body.slice(0, 300);
    }
  }
}
