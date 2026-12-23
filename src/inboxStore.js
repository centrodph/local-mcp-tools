import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { EventEmitter } from 'events';

export const INBOX_CATEGORIES = Object.freeze({
  WORK_IN_PROGRESS: 'work_in_progress',
  NEED_ATTENTION: 'need_attention',
  CHAT_COMMUNICATION: 'chat_communication',
});

export const VALID_CATEGORIES = Object.freeze(Object.values(INBOX_CATEGORIES));

export const INBOX_STATUSES = Object.freeze({
  OPEN: 'open',
  RESOLVED: 'resolved',
});

export const VALID_STATUSES = Object.freeze(Object.values(INBOX_STATUSES));

export const DEFAULT_INBOX_PORT = 3199;
export const DEFAULT_ALARM_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes
export const DEFAULT_STORE_PATH = path.join(os.homedir(), '.local-mcp-tools', 'inbox-store.json');

export function normalizeCategory(value) {
  const normalized = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (normalized === 'wip' || normalized === 'work_in_progress') {
    return INBOX_CATEGORIES.WORK_IN_PROGRESS;
  }
  if (normalized === 'attention' || normalized === 'need_attention' || normalized === 'needs_attention' || normalized === 'urgent') {
    return INBOX_CATEGORIES.NEED_ATTENTION;
  }
  if (normalized === 'chat' || normalized === 'chat_communication' || normalized === 'communication') {
    return INBOX_CATEGORIES.CHAT_COMMUNICATION;
  }
  throw new Error(
    `Invalid category "${value}". Use one of: ${VALID_CATEGORIES.join(', ')}.`,
  );
}

export function normalizeStatus(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === INBOX_STATUSES.OPEN || normalized === INBOX_STATUSES.RESOLVED) {
    return normalized;
  }
  throw new Error(`Invalid status "${value}". Use "open" or "resolved".`);
}

function generateId(prefix = 'msg') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Persistent JSON-backed store and 2-minute alarm scheduler for agent inbox messages.
 *
 * Alarm behavior for `need_attention` messages:
 * - On creation (or when transitioning into `need_attention` while open & unmuted):
 *   triggers `onInitialAttention(message)` (alarm sound + Spanish female voice).
 * - Every `alarmIntervalMs` (default 2 minutes) while still `need_attention`, `open`,
 *   and `muted === false`: triggers `onReminderAlarm(message)` (alarm sound only).
 * - When the user replies, mutes, resolves, or deletes the message, its alarm stops.
 */
export class InboxStore extends EventEmitter {
  /**
   * @param {{
   *   storePath?: string,
   *   alarmIntervalMs?: number,
   *   onInitialAttention?: (message: object) => Promise<void> | void,
   *   onReminderAlarm?: (message: object) => Promise<void> | void,
   *   onChatNotification?: (message: object) => Promise<void> | void,
   *   enableTimers?: boolean,
   * }} [options]
   */
  constructor(options = {}) {
    super();
    this.storePath = options.storePath || process.env.INBOX_STORE_PATH || DEFAULT_STORE_PATH;
    const configuredInterval = Number(options.alarmIntervalMs ?? process.env.INBOX_ALARM_INTERVAL_MS);
    this.alarmIntervalMs =
      Number.isFinite(configuredInterval) && configuredInterval >= 500
        ? Math.round(configuredInterval)
        : DEFAULT_ALARM_INTERVAL_MS;
    this.onInitialAttention = options.onInitialAttention || (() => {});
    this.onReminderAlarm = options.onReminderAlarm || (() => {});
    this.onChatNotification = options.onChatNotification || (() => {});
    this.enableTimers = options.enableTimers !== false;

    /** @type {Map<string, object>} */
    this._messages = new Map();
    /** @type {Map<string, ReturnType<typeof setInterval>>} */
    this._alarmTimers = new Map();
    /** @type {Map<string, Set<(reply: object, message: object) => void>>} */
    this._replyWaiters = new Map();

    this._loadFromDisk();
    if (this.enableTimers) {
      this._restoreTimers();
    }
  }

  _loadFromDisk() {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    try {
      const raw = fs.readFileSync(this.storePath, 'utf8').trim();
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed?.messages) ? parsed.messages : [];
      for (const msg of list) {
        if (msg && msg.id) {
          this._messages.set(msg.id, msg);
        }
      }
    } catch {
      // If corrupted, start clean rather than crashing the daemon
    }
  }

  _saveToDisk() {
    if (!this.storePath) return;
    const dir = path.dirname(this.storePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify(
      {
        version: 1,
        updatedAt: new Date().toISOString(),
        messages: this.listMessages(),
      },
      null,
      2,
    );
    const tmpPath = `${this.storePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${payload}\n`, 'utf8');
    fs.renameSync(tmpPath, this.storePath);
  }

  _restoreTimers() {
    for (const message of this._messages.values()) {
      if (this._shouldRingAlarm(message)) {
        this._startAlarmTimer(message.id);
      }
    }
  }

  _shouldRingAlarm(message) {
    return Boolean(
      message
      && message.category === INBOX_CATEGORIES.NEED_ATTENTION
      && message.status === INBOX_STATUSES.OPEN
      && !message.muted,
    );
  }

  _stopAlarmTimer(messageId) {
    const timer = this._alarmTimers.get(messageId);
    if (timer) {
      clearInterval(timer);
      this._alarmTimers.delete(messageId);
    }
    const msg = this._messages.get(messageId);
    if (msg && msg.nextAlarmAt) {
      msg.nextAlarmAt = null;
    }
  }

  _startAlarmTimer(messageId) {
    if (!this.enableTimers) return;
    this._stopAlarmTimer(messageId);
    const msg = this._messages.get(messageId);
    if (!this._shouldRingAlarm(msg)) return;

    msg.nextAlarmAt = new Date(Date.now() + this.alarmIntervalMs).toISOString();
    const timer = setInterval(() => {
      const current = this._messages.get(messageId);
      if (!this._shouldRingAlarm(current)) {
        this._stopAlarmTimer(messageId);
        return;
      }
      current.alarmCount = (Number(current.alarmCount) || 0) + 1;
      current.lastAlarmAt = new Date().toISOString();
      current.nextAlarmAt = new Date(Date.now() + this.alarmIntervalMs).toISOString();
      current.updatedAt = current.lastAlarmAt;
      this._saveToDisk();

      const snapshot = this._clone(current);
      this.emit('alarm', snapshot);
      this.emit('change', { type: 'alarm', message: snapshot });
      Promise.resolve(this.onReminderAlarm(snapshot)).catch(() => {});
    }, this.alarmIntervalMs);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this._alarmTimers.set(messageId, timer);
  }

  _clone(message) {
    return message ? JSON.parse(JSON.stringify(message)) : null;
  }

  _emitChange(type, message) {
    const snapshot = this._clone(message);
    this.emit('change', { type, message: snapshot, summary: this.getSummary() });
    return snapshot;
  }

  /**
   * Returns aggregate counts by category and active alarms.
   */
  getSummary() {
    let openTotal = 0;
    let needAttentionOpen = 0;
    let activeAlarms = 0;
    let workInProgressOpen = 0;
    let chatOpen = 0;
    let resolvedTotal = 0;

    for (const msg of this._messages.values()) {
      if (msg.status === INBOX_STATUSES.RESOLVED) {
        resolvedTotal += 1;
        continue;
      }
      openTotal += 1;
      if (msg.category === INBOX_CATEGORIES.NEED_ATTENTION) {
        needAttentionOpen += 1;
        if (!msg.muted) activeAlarms += 1;
      } else if (msg.category === INBOX_CATEGORIES.WORK_IN_PROGRESS) {
        workInProgressOpen += 1;
      } else if (msg.category === INBOX_CATEGORIES.CHAT_COMMUNICATION) {
        chatOpen += 1;
      }
    }

    return {
      total: this._messages.size,
      openTotal,
      resolvedTotal,
      needAttentionOpen,
      activeAlarms,
      workInProgressOpen,
      chatOpen,
      alarmIntervalMs: this.alarmIntervalMs,
    };
  }

  /**
   * Lists messages ordered by priority (open need_attention first) and newest updatedAt.
   * @param {{ category?: string, status?: string, agent?: string }} [filters]
   */
  listMessages(filters = {}) {
    const categoryFilter = filters.category ? normalizeCategory(filters.category) : null;
    const statusFilter = filters.status ? normalizeStatus(filters.status) : null;
    const agentFilter = filters.agent ? String(filters.agent).trim().toLowerCase() : null;

    const results = [];
    for (const msg of this._messages.values()) {
      if (categoryFilter && msg.category !== categoryFilter) continue;
      if (statusFilter && msg.status !== statusFilter) continue;
      if (agentFilter && !String(msg.agent || '').toLowerCase().includes(agentFilter)) continue;
      results.push(this._clone(msg));
    }

    const rank = (m) => {
      if (m.status === INBOX_STATUSES.RESOLVED) return 3;
      if (m.category === INBOX_CATEGORIES.NEED_ATTENTION && !m.muted) return 0;
      if (m.category === INBOX_CATEGORIES.NEED_ATTENTION) return 1;
      return 2;
    };

    results.sort((a, b) => {
      const rDiff = rank(a) - rank(b);
      if (rDiff !== 0) return rDiff;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });

    return results;
  }

  getMessage(id) {
    return this._clone(this._messages.get(id));
  }

  /**
   * Creates a new inbox message from an agent.
   * @param {{
   *   agent?: string,
   *   project?: string,
   *   category: string,
   *   title: string,
   *   body?: string,
   *   metadata?: object,
   * }} input
   */
  createMessage(input = {}) {
    const category = normalizeCategory(input.category);
    const title = String(input.title || '').trim();
    if (!title) {
      throw new Error('Message title cannot be empty.');
    }

    const now = new Date().toISOString();
    const message = {
      id: generateId('msg'),
      agent: String(input.agent || 'Agente').trim() || 'Agente',
      project: String(input.project || '').trim(),
      category,
      title,
      body: String(input.body || '').trim(),
      status: INBOX_STATUSES.OPEN,
      muted: false,
      alarmCount: category === INBOX_CATEGORIES.NEED_ATTENTION ? 1 : 0,
      lastAlarmAt: category === INBOX_CATEGORIES.NEED_ATTENTION ? now : null,
      nextAlarmAt: null,
      metadata: input.metadata && typeof input.metadata === 'object' ? { ...input.metadata } : {},
      replies: [],
      createdAt: now,
      updatedAt: now,
    };

    this._messages.set(message.id, message);

    if (this._shouldRingAlarm(message)) {
      this._startAlarmTimer(message.id);
    }

    this._saveToDisk();
    const snapshot = this._emitChange('created', message);

    if (category === INBOX_CATEGORIES.NEED_ATTENTION) {
      Promise.resolve(this.onInitialAttention(snapshot)).catch(() => {});
    } else if (category === INBOX_CATEGORIES.CHAT_COMMUNICATION) {
      Promise.resolve(this.onChatNotification(snapshot)).catch(() => {});
    }

    return snapshot;
  }

  /**
   * Updates an existing message's category, status, title, body, or muted state.
   */
  updateMessage(id, patch = {}) {
    const msg = this._messages.get(id);
    if (!msg) {
      throw new Error(`Message not found: ${id}`);
    }

    const wasRinging = this._shouldRingAlarm(msg);
    const prevCategory = msg.category;

    if (patch.category !== undefined) {
      msg.category = normalizeCategory(patch.category);
      if (msg.category === INBOX_CATEGORIES.NEED_ATTENTION && prevCategory !== INBOX_CATEGORIES.NEED_ATTENTION) {
        msg.muted = false;
      }
    }
    if (patch.status !== undefined) {
      msg.status = normalizeStatus(patch.status);
    }
    if (patch.title !== undefined) {
      const nextTitle = String(patch.title).trim();
      if (!nextTitle) throw new Error('Message title cannot be empty.');
      msg.title = nextTitle;
    }
    if (patch.body !== undefined) {
      msg.body = String(patch.body).trim();
    }
    if (patch.project !== undefined) {
      msg.project = String(patch.project).trim();
    }
    if (patch.agent !== undefined) {
      const nextAgent = String(patch.agent).trim();
      if (nextAgent) msg.agent = nextAgent;
    }
    if (patch.muted !== undefined) {
      msg.muted = Boolean(patch.muted);
    }

    msg.updatedAt = new Date().toISOString();

    const shouldRingNow = this._shouldRingAlarm(msg);
    let triggerInitialAttention = false;

    if (!shouldRingNow) {
      this._stopAlarmTimer(msg.id);
    } else if (!wasRinging && shouldRingNow) {
      msg.alarmCount = (Number(msg.alarmCount) || 0) + 1;
      msg.lastAlarmAt = msg.updatedAt;
      this._startAlarmTimer(msg.id);
      triggerInitialAttention = true;
    }

    this._saveToDisk();
    const snapshot = this._emitChange('updated', msg);

    if (triggerInitialAttention) {
      Promise.resolve(this.onInitialAttention(snapshot)).catch(() => {});
    }

    return snapshot;
  }

  /**
   * Appends a reply from either the user or the agent.
   * When the user replies to a `need_attention` message, its repeating alarm is automatically silenced.
   *
   * @param {string} id
   * @param {{ sender?: 'user' | 'agent', text: string, resolve?: boolean, retriggerAttention?: boolean }} input
   */
  addReply(id, input = {}) {
    const msg = this._messages.get(id);
    if (!msg) {
      throw new Error(`Message not found: ${id}`);
    }

    const text = String(input.text || '').trim();
    if (!text) {
      throw new Error('Reply text cannot be empty.');
    }

    const sender = input.sender === 'agent' ? 'agent' : 'user';
    const now = new Date().toISOString();
    const reply = {
      id: generateId('rep'),
      sender,
      text,
      createdAt: now,
    };

    msg.replies.push(reply);
    msg.updatedAt = now;

    let triggerInitialAttention = false;

    if (sender === 'user') {
      // User answered -> stop nagging alarm!
      msg.muted = true;
      this._stopAlarmTimer(msg.id);
      if (input.resolve) {
        msg.status = INBOX_STATUSES.RESOLVED;
      }
    } else if (sender === 'agent' && input.retriggerAttention && msg.status === INBOX_STATUSES.OPEN) {
      msg.category = INBOX_CATEGORIES.NEED_ATTENTION;
      msg.muted = false;
      msg.alarmCount = (Number(msg.alarmCount) || 0) + 1;
      msg.lastAlarmAt = now;
      this._startAlarmTimer(msg.id);
      triggerInitialAttention = true;
    }

    this._saveToDisk();
    const snapshot = this._emitChange('replied', msg);

    if (sender === 'user') {
      this._notifyReplyWaiters(id, reply, snapshot);
    } else if (triggerInitialAttention) {
      Promise.resolve(this.onInitialAttention(snapshot)).catch(() => {});
    } else if (msg.category === INBOX_CATEGORIES.CHAT_COMMUNICATION) {
      Promise.resolve(this.onChatNotification(snapshot)).catch(() => {});
    }

    return { message: snapshot, reply: { ...reply } };
  }

  muteMessage(id, muted = true) {
    return this.updateMessage(id, { muted: Boolean(muted) });
  }

  resolveMessage(id) {
    return this.updateMessage(id, { status: INBOX_STATUSES.RESOLVED, muted: true });
  }

  reopenMessage(id) {
    return this.updateMessage(id, { status: INBOX_STATUSES.OPEN });
  }

  deleteMessage(id) {
    const existing = this._messages.get(id);
    if (!existing) {
      return false;
    }
    this._stopAlarmTimer(id);
    this._messages.delete(id);
    this._saveToDisk();
    this._emitChange('deleted', existing);
    return true;
  }

  /**
   * Mutes all currently active `need_attention` alarms.
   * @returns {{ mutedCount: number, summary: object }}
   */
  silenceAllAlarms() {
    let mutedCount = 0;
    const now = new Date().toISOString();
    for (const msg of this._messages.values()) {
      if (this._shouldRingAlarm(msg)) {
        msg.muted = true;
        msg.updatedAt = now;
        this._stopAlarmTimer(msg.id);
        mutedCount += 1;
      }
    }
    if (mutedCount > 0) {
      this._saveToDisk();
      this.emit('change', { type: 'silenced_all', mutedCount, summary: this.getSummary() });
    }
    return { mutedCount, summary: this.getSummary() };
  }

  _notifyReplyWaiters(messageId, reply, messageSnapshot) {
    const waiters = this._replyWaiters.get(messageId);
    if (!waiters || waiters.size === 0) return;
    this._replyWaiters.delete(messageId);
    for (const callback of waiters) {
      try {
        callback({ ...reply }, messageSnapshot);
      } catch {
        // Ignore waiter errors
      }
    }
  }

  /**
   * Waits for the next user reply on a message (after `afterReplyId` if given).
   *
   * @param {string} id
   * @param {{ timeoutMs?: number, afterReplyId?: string }} [options]
   * @returns {Promise<{ timedOut: boolean, reply: object | null, message: object | null }>}
   */
  waitForUserReply(id, options = {}) {
    const current = this._messages.get(id);
    if (!current) {
      return Promise.reject(new Error(`Message not found: ${id}`));
    }

    const afterReplyId = options.afterReplyId || null;
    const existingUserReplies = current.replies.filter((r) => r.sender === 'user');
    if (afterReplyId) {
      const idx = current.replies.findIndex((r) => r.id === afterReplyId);
      const newer = (idx >= 0 ? current.replies.slice(idx + 1) : current.replies).find(
        (r) => r.sender === 'user',
      );
      if (newer) {
        return Promise.resolve({
          timedOut: false,
          reply: { ...newer },
          message: this._clone(current),
        });
      }
    } else if (existingUserReplies.length > 0 && options.returnExisting) {
      const latest = existingUserReplies[existingUserReplies.length - 1];
      return Promise.resolve({
        timedOut: false,
        reply: { ...latest },
        message: this._clone(current),
      });
    }

    const timeoutMs = Math.max(100, Math.min(Number(options.timeoutMs ?? 300_000), 3_600_000));

    return new Promise((resolve) => {
      let settled = false;
      const onReply = (reply, message) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, reply, message });
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const waiters = this._replyWaiters.get(id);
        if (waiters) {
          waiters.delete(onReply);
          if (waiters.size === 0) this._replyWaiters.delete(id);
        }
        resolve({
          timedOut: true,
          reply: null,
          message: this.getMessage(id),
        });
      }, timeoutMs);

      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      if (!this._replyWaiters.has(id)) {
        this._replyWaiters.set(id, new Set());
      }
      this._replyWaiters.get(id).add(onReply);
    });
  }

  close() {
    for (const timer of this._alarmTimers.values()) {
      clearInterval(timer);
    }
    this._alarmTimers.clear();
    this._replyWaiters.clear();
  }
}
