import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { DEFAULT_INBOX_PORT } from './inboxStore.js';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = path.join(SRC_DIR, 'inboxDaemon.js');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Lightweight HTTP client for talking to the local Agent Inbox daemon (`127.0.0.1:3199`).
 * Can auto-start the daemon transparently in the background if it is not running yet.
 */
export class InboxClient {
  /**
   * @param {{
   *   baseUrl?: string,
   *   autoStart?: boolean,
   *   fetchImpl?: typeof fetch,
   * }} [options]
   */
  constructor(options = {}) {
    const port = Number(process.env.INBOX_PORT || DEFAULT_INBOX_PORT);
    const host = process.env.INBOX_HOST || '127.0.0.1';
    this.baseUrl = (options.baseUrl || process.env.INBOX_URL || `http://${host}:${port}`).replace(/\/+$/, '');
    this.autoStart = options.autoStart !== false;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
  }

  async isHealthy() {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(1500),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async ensureDaemonRunning() {
    if (await this.isHealthy()) return true;
    if (!this.autoStart) {
      throw new Error(`Agent Inbox daemon is not reachable at ${this.baseUrl}`);
    }

    const child = spawn(process.execPath, [DAEMON_SCRIPT], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();

    for (let attempt = 0; attempt < 25; attempt += 1) {
      await sleep(120);
      if (await this.isHealthy()) {
        return true;
      }
    }

    throw new Error(`Failed to auto-start Agent Inbox daemon at ${this.baseUrl}`);
  }

  async request(method, route, body) {
    await this.ensureDaemonRunning();
    const init = {
      method,
      headers: {},
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const res = await this.fetchImpl(`${this.baseUrl}${route}`, init);
    const text = await res.text();
    let parsed = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }

    if (!res.ok) {
      throw new Error(parsed?.error || `Inbox daemon error (${res.status} ${res.statusText})`);
    }
    return parsed;
  }

  listMessages({ category, status, agent } = {}) {
    const params = new URLSearchParams();
    if (category) params.set('category', category);
    if (status) params.set('status', status);
    if (agent) params.set('agent', agent);
    const qs = params.toString();
    return this.request('GET', `/api/messages${qs ? `?${qs}` : ''}`);
  }

  getMessage(id) {
    return this.request('GET', `/api/messages/${encodeURIComponent(id)}`);
  }

  createMessage(payload) {
    return this.request('POST', '/api/messages', payload);
  }

  updateMessage(id, patch) {
    return this.request('PATCH', `/api/messages/${encodeURIComponent(id)}`, patch);
  }

  addReply(id, payload) {
    return this.request('POST', `/api/messages/${encodeURIComponent(id)}/reply`, payload);
  }

  waitForUserReply(id, { timeoutSeconds = 300, afterReplyId, returnExisting = false } = {}) {
    const params = new URLSearchParams();
    params.set('timeout', String(timeoutSeconds));
    if (afterReplyId) params.set('afterReplyId', afterReplyId);
    if (returnExisting) params.set('returnExisting', 'true');
    return this.request('GET', `/api/messages/${encodeURIComponent(id)}/wait?${params.toString()}`);
  }

  resolveMessage(id) {
    return this.request('POST', `/api/messages/${encodeURIComponent(id)}/resolve`, {});
  }

  muteMessage(id, muted = true) {
    return this.request('POST', `/api/messages/${encodeURIComponent(id)}/mute`, { muted });
  }

  silenceAllAlarms() {
    return this.request('POST', '/api/silence-all', {});
  }
}
