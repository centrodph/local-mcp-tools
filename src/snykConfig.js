import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Load .env from CWD first, then fallback to project root so stdio MCP servers
// launched from arbitrary directories (Cursor / AGY) still find Snyk credentials.
dotenv.config();
dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });

export const DEFAULT_SNYK_API_BASE_URL = 'https://api.snyk.io';
export const DEFAULT_SNYK_APP_BASE_URL = 'https://app.snyk.io';
export const DEFAULT_SNYK_API_VERSION = '2024-10-15';

/**
 * @param {string[]} names Environment variable names, in preference order.
 * @returns {string}
 */
function firstEnvironmentValue(names) {
  for (const name of names) {
    const value = (process.env[name] || '').trim();
    if (value) return value;
  }
  return '';
}

/**
 * Normalizes a base URL by removing trailing slashes.
 * @param {string} url
 * @param {string} fallback
 * @returns {string}
 */
function normalizeBaseUrl(url, fallback) {
  const value = (url || '').trim() || fallback;
  return value.replace(/\/+$/, '');
}

/**
 * Reads Snyk Cloud API settings from the environment.
 * @returns {object}
 */
export function getSnykConfig() {
  const apiToken = firstEnvironmentValue([
    'SNYK_TOKEN',
    'SNYK_API_TOKEN',
  ]);
  const defaultOrg = firstEnvironmentValue([
    'SNYK_ORG',
    'SNYK_CFG_ORG',
  ]);
  const apiBaseUrl = normalizeBaseUrl(process.env.SNYK_API_BASE_URL, DEFAULT_SNYK_API_BASE_URL);
  const appBaseUrl = normalizeBaseUrl(process.env.SNYK_APP_BASE_URL, DEFAULT_SNYK_APP_BASE_URL);
  const apiVersion = (process.env.SNYK_API_VERSION || '').trim() || DEFAULT_SNYK_API_VERSION;

  const configured = Boolean(apiToken);
  const configurationError = configured
    ? ''
    : 'Snyk is not configured. Set SNYK_TOKEN (and optionally SNYK_CFG_ORG or SNYK_ORG) in .env or your shell environment.';

  return {
    configured,
    configurationError,
    apiToken,
    defaultOrg,
    apiBaseUrl,
    appBaseUrl,
    apiVersion,
  };
}
