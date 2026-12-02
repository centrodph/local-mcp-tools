import {
  DEFAULT_SNYK_API_BASE_URL,
  DEFAULT_SNYK_API_VERSION,
} from './snykConfig.js';

const DEFAULT_TIMEOUT_MS = 20000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const noopLogger = {
  info() {},
  warn() {},
  error() {},
};

/**
 * Clamps page size to Snyk REST API's accepted [10, 100] range.
 * @param {number|undefined} limit
 * @param {number} [fallback=100]
 * @returns {number}
 */
export function clampRestLimit(limit, fallback = 100) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(10, Math.min(100, Math.trunc(n)));
}

/**
 * Extracts a concise human-readable error message from Snyk REST (JSON:API) or v1 responses.
 * @param {number} status
 * @param {string} statusText
 * @param {string} rawText
 * @returns {string}
 */
function formatSnykError(status, statusText, rawText) {
  let detail = '';
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
        detail = parsed.errors
          .map((e) => [e.title, e.detail].filter(Boolean).join(': '))
          .filter(Boolean)
          .join(' | ');
      } else if (parsed?.message) {
        detail = parsed.message;
      } else if (parsed?.error) {
        detail = typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error);
      }
    } catch {
      detail = rawText.trim().slice(0, 300);
    }
  }
  const suffix = detail ? ` — ${detail}` : '';
  return `Snyk API request failed (${status} ${statusText || ''})${suffix}`.trim();
}

export class SnykClient {
  /**
   * @param {{
   *   apiToken: string,
   *   defaultOrg?: string,
   *   apiBaseUrl?: string,
   *   apiVersion?: string,
   *   timeoutMs?: number,
   *   fetchImpl?: typeof fetch,
   *   logger?: object,
   * }} options
   */
  constructor(options = {}) {
    if (!options.apiToken) {
      throw new Error('SnykClient requires apiToken.');
    }
    this.apiToken = options.apiToken;
    this.defaultOrg = (options.defaultOrg || '').trim();
    this.apiBaseUrl = (options.apiBaseUrl || DEFAULT_SNYK_API_BASE_URL).replace(/\/+$/, '');
    this.apiVersion = (options.apiVersion || DEFAULT_SNYK_API_VERSION).trim();
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.logger = options.logger || noopLogger;
    this._orgsCache = null;
  }

  /**
   * Resolves a relative path or absolute URL against apiBaseUrl.
   * @param {string} pathOrUrl
   * @param {Record<string, string|number|boolean|string[]|undefined>} [query]
   * @returns {string}
   */
  buildUrl(pathOrUrl, query = {}) {
    const isAbsolute = /^https?:\/\//i.test(pathOrUrl);
    const url = new URL(isAbsolute ? pathOrUrl : `${this.apiBaseUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`);

    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      if (Array.isArray(value)) {
        const cleaned = value.map((v) => String(v).trim()).filter(Boolean);
        if (cleaned.length > 0) {
          url.searchParams.set(key, cleaned.join(','));
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }

    return url.toString();
  }

  /**
   * Performs an authenticated Snyk REST API request.
   * @param {string} pathOrUrl
   * @param {{ method?: string, query?: object, body?: object, version?: string }} [options]
   * @returns {Promise<any>}
   */
  async restRequest(pathOrUrl, options = {}) {
    const method = options.method || 'GET';
    const isAbsoluteOrHasVersion = /[?&]version=/.test(pathOrUrl);
    const query = { ...(options.query || {}) };
    if (!isAbsoluteOrHasVersion && !query.version) {
      query.version = options.version || this.apiVersion;
    }

    const url = this.buildUrl(pathOrUrl, query);
    const headers = {
      Authorization: `token ${this.apiToken}`,
      Accept: 'application/vnd.api+json',
    };
    const fetchOptions = { method, headers };

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/vnd.api+json';
      fetchOptions.body = JSON.stringify(options.body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    fetchOptions.signal = controller.signal;

    try {
      const response = await this.fetchImpl(url, fetchOptions);
      const rawText = await response.text();

      if (!response.ok) {
        throw new Error(formatSnykError(response.status, response.statusText, rawText));
      }
      if (!rawText || response.status === 204) {
        return null;
      }
      return JSON.parse(rawText);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Performs an authenticated Snyk v1 API request (used for aggregated issues, ignores, dep-graph).
   * @param {string} apiPath
   * @param {{ method?: string, query?: object, body?: object }} [options]
   * @returns {Promise<any>}
   */
  async v1Request(apiPath, options = {}) {
    const method = options.method || 'GET';
    const url = this.buildUrl(`/v1${apiPath.startsWith('/') ? '' : '/'}${apiPath}`, options.query || {});
    const headers = {
      Authorization: `token ${this.apiToken}`,
      Accept: 'application/json',
    };
    const fetchOptions = { method, headers };

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify(options.body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    fetchOptions.signal = controller.signal;

    try {
      const response = await this.fetchImpl(url, fetchOptions);
      const rawText = await response.text();

      if (!response.ok) {
        throw new Error(formatSnykError(response.status, response.statusText, rawText));
      }
      if (!rawText || response.status === 204) {
        return null;
      }
      return JSON.parse(rawText);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Paginates a Snyk REST collection endpoint using `links.next`.
   * @param {string} initialPath
   * @param {{ query?: object, maxPages?: number }} [options]
   * @returns {Promise<{ data: any[], truncated: boolean, pagesFetched: number }>}
   */
  async paginateRest(initialPath, options = {}) {
    const maxPages = Math.max(1, Math.min(50, Number(options.maxPages) || 5));
    const items = [];
    let nextUrl = initialPath;
    let query = options.query || {};
    let pagesFetched = 0;
    let hasMore = false;

    while (nextUrl && pagesFetched < maxPages) {
      const page = await this.restRequest(nextUrl, { query });
      pagesFetched += 1;
      query = {}; // subsequent cursor links already carry all query parameters

      if (Array.isArray(page?.data)) {
        items.push(...page.data);
      }

      const rawNext = typeof page?.links?.next === 'string'
        ? page.links.next
        : page?.links?.next?.href;

      if (rawNext) {
        nextUrl = rawNext;
        hasMore = true;
      } else {
        nextUrl = null;
        hasMore = false;
      }
    }

    return {
      data: items,
      truncated: Boolean(hasMore && nextUrl),
      pagesFetched,
    };
  }

  /**
   * Fetch the authenticated Snyk user profile.
   */
  async getSelf() {
    const res = await this.restRequest('/rest/self');
    return res?.data || null;
  }

  /**
   * List Snyk organizations accessible to this token.
   * @param {{ limit?: number, maxPages?: number }} [options]
   */
  async listOrgs(options = {}) {
    const limit = clampRestLimit(options.limit, 100);
    const result = await this.paginateRest('/rest/orgs', {
      query: { limit },
      maxPages: options.maxPages || 5,
    });
    const orgs = result.data.map((item) => ({
      id: item.id,
      slug: item.attributes?.slug || '',
      name: item.attributes?.name || '',
      groupId: item.attributes?.group_id || null,
      isPersonal: Boolean(item.attributes?.is_personal),
    }));
    return {
      orgs,
      truncated: result.truncated,
    };
  }

  /**
   * Resolves an organization slug, display name, or UUID to `{ id, slug, name }`.
   * Falls back to `defaultOrg`, then `/rest/self` default_org_context, then first accessible org.
   * @param {string} [orgInput]
   * @returns {Promise<{ id: string, slug: string, name: string }>}
   */
  async resolveOrg(orgInput) {
    const requested = (orgInput || '').trim() || this.defaultOrg;

    if (!this._orgsCache) {
      const { orgs } = await this.listOrgs({ limit: 100, maxPages: 5 });
      this._orgsCache = orgs;
    }

    const orgs = this._orgsCache;

    if (requested) {
      const needle = requested.toLowerCase();
      const match = orgs.find(
        (o) =>
          o.id.toLowerCase() === needle
          || o.slug.toLowerCase() === needle
          || o.name.toLowerCase() === needle,
      );
      if (match) return match;

      if (UUID_PATTERN.test(requested)) {
        return { id: requested, slug: requested, name: requested };
      }

      const available = orgs.map((o) => `${o.slug} (${o.id})`).join(', ');
      throw new Error(
        `Snyk organization "${requested}" was not found. Accessible orgs: ${available || 'none'}.`,
      );
    }

    // No org specified: check /rest/self default_org_context first
    const self = await this.getSelf().catch(() => null);
    const defaultId = self?.attributes?.default_org_context;
    if (defaultId) {
      const match = orgs.find((o) => o.id === defaultId);
      if (match) return match;
      return { id: defaultId, slug: defaultId, name: defaultId };
    }

    if (orgs.length > 0) {
      return orgs[0];
    }

    throw new Error('No accessible Snyk organizations found for this SNYK_TOKEN.');
  }

  /**
   * List targets (e.g. Git repositories) in an organization.
   * @param {string} orgId
   * @param {{ displayName?: string, origin?: string, excludeEmpty?: boolean, limit?: number, maxPages?: number }} [options]
   */
  async listTargets(orgId, options = {}) {
    const query = {
      limit: clampRestLimit(options.limit, 100),
    };
    if (options.displayName) query.display_name = options.displayName;
    if (options.origin) query.origin = options.origin;
    if (options.excludeEmpty !== undefined) query.exclude_empty = Boolean(options.excludeEmpty);

    return this.paginateRest(`/rest/orgs/${encodeURIComponent(orgId)}/targets`, {
      query,
      maxPages: options.maxPages || 5,
    });
  }

  /**
   * List projects in an organization.
   * @param {string} orgId
   * @param {{
   *   targetId?: string,
   *   ids?: string[],
   *   names?: string[],
   *   types?: string[],
   *   origins?: string[],
   *   includeIssueCounts?: boolean,
   *   limit?: number,
   *   maxPages?: number,
   * }} [options]
   */
  async listProjects(orgId, options = {}) {
    const query = {
      limit: clampRestLimit(options.limit, 100),
    };
    if (options.includeIssueCounts !== false) {
      query['meta.latest_issue_counts'] = true;
    }
    if (options.targetId) query.target_id = options.targetId;
    if (Array.isArray(options.ids) && options.ids.length > 0) query.ids = options.ids;
    if (Array.isArray(options.names) && options.names.length > 0) query.names = options.names;
    if (Array.isArray(options.types) && options.types.length > 0) query.types = options.types;
    if (Array.isArray(options.origins) && options.origins.length > 0) query.origins = options.origins;

    return this.paginateRest(`/rest/orgs/${encodeURIComponent(orgId)}/projects`, {
      query,
      maxPages: options.maxPages || 10,
    });
  }

  /**
   * Get a single project by ID.
   * @param {string} orgId
   * @param {string} projectId
   * @param {{ includeIssueCounts?: boolean }} [options]
   */
  async getProject(orgId, projectId, options = {}) {
    const query = {};
    if (options.includeIssueCounts !== false) {
      query['meta.latest_issue_counts'] = true;
    }
    const res = await this.restRequest(
      `/rest/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}`,
      { query },
    );
    return res?.data || null;
  }

  /**
   * List issues across an organization or scoped to a single project.
   * @param {string} orgId
   * @param {{
   *   projectId?: string,
   *   severities?: string[],
   *   types?: string[],
   *   status?: string,
   *   ignored?: boolean,
   *   limit?: number,
   *   maxPages?: number,
   * }} [options]
   */
  async listIssues(orgId, options = {}) {
    const query = {
      limit: clampRestLimit(options.limit, 100),
    };
    if (options.projectId) {
      query['scan_item.id'] = options.projectId;
      query['scan_item.type'] = 'project';
    }
    if (Array.isArray(options.severities) && options.severities.length > 0) {
      query.effective_severity_level = options.severities;
    }
    if (Array.isArray(options.types) && options.types.length > 0) {
      query.type = options.types;
    }
    if (options.status) {
      query.status = options.status;
    }
    if (typeof options.ignored === 'boolean') {
      query.ignored = options.ignored;
    }

    return this.paginateRest(`/rest/orgs/${encodeURIComponent(orgId)}/issues`, {
      query,
      maxPages: options.maxPages || 5,
    });
  }

  /**
   * Get a single REST issue by ID.
   * @param {string} orgId
   * @param {string} issueId
   */
  async getIssue(orgId, issueId) {
    const res = await this.restRequest(
      `/rest/orgs/${encodeURIComponent(orgId)}/issues/${encodeURIComponent(issueId)}`,
    );
    return res?.data || null;
  }

  /**
   * Fetch rich SCA aggregated issues (v1 API) for a dependency project.
   * Includes `introducedThrough`, `fixInfo.upgradePath`, `priorityScore`, `cvssScore`, `CVE`, and `CWE`.
   * @param {string} orgId
   * @param {string} projectId
   * @param {{
   *   includeDescription?: boolean,
   *   includeIntroducedThrough?: boolean,
   *   severities?: string[],
   *   types?: string[],
   *   ignored?: boolean,
   *   patched?: boolean,
   * }} [options]
   */
  async getProjectAggregatedIssues(orgId, projectId, options = {}) {
    const filters = {};
    if (Array.isArray(options.severities) && options.severities.length > 0) {
      filters.severities = options.severities;
    }
    if (Array.isArray(options.types) && options.types.length > 0) {
      filters.types = options.types;
    }
    if (typeof options.ignored === 'boolean') {
      filters.ignored = options.ignored;
    }
    if (typeof options.patched === 'boolean') {
      filters.patched = options.patched;
    }

    const body = {
      includeDescription: Boolean(options.includeDescription),
      includeIntroducedThrough: options.includeIntroducedThrough !== false,
    };
    if (Object.keys(filters).length > 0) {
      body.filters = filters;
    }

    return this.v1Request(
      `/org/${encodeURIComponent(orgId)}/project/${encodeURIComponent(projectId)}/aggregated-issues`,
      { method: 'POST', body },
    );
  }

  /**
   * Fetch active ignore rules for a project (v1 API).
   * @param {string} orgId
   * @param {string} projectId
   */
  async getProjectIgnores(orgId, projectId) {
    return this.v1Request(
      `/org/${encodeURIComponent(orgId)}/project/${encodeURIComponent(projectId)}/ignores`,
    );
  }

  /**
   * Fetch the dependency graph of a project (v1 API).
   * @param {string} orgId
   * @param {string} projectId
   */
  async getProjectDepGraph(orgId, projectId) {
    return this.v1Request(
      `/org/${encodeURIComponent(orgId)}/project/${encodeURIComponent(projectId)}/dep-graph`,
    );
  }
}
