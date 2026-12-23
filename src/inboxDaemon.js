#!/usr/bin/env node

import http from 'http';
import path from 'path';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import {
  DEFAULT_ALARM_INTERVAL_MS,
  DEFAULT_INBOX_PORT,
  InboxStore,
} from './inboxStore.js';
import { VoiceService } from './voiceService.js';

export const DEFAULT_INBOX_HOST = '127.0.0.1';
const ALARM_SOUND = process.env.INBOX_ALARM_SOUND || 'Sosumi';
const CHAT_SOUND = process.env.INBOX_CHAT_SOUND || 'Pop';

function escapeAppleScriptString(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ')
    .slice(0, 220);
}

/**
 * Displays a native macOS Notification Center banner using `osascript` (best-effort).
 */
export function showMacNotification({ title, subtitle = '', body = '' }) {
  if (process.platform !== 'darwin') return;
  const safeBody = escapeAppleScriptString(body || title);
  const safeTitle = escapeAppleScriptString(title || 'Agent Inbox');
  const safeSubtitle = escapeAppleScriptString(subtitle);
  const script = safeSubtitle
    ? `display notification "${safeBody}" with title "${safeTitle}" subtitle "${safeSubtitle}"`
    : `display notification "${safeBody}" with title "${safeTitle}"`;

  execFile('osascript', ['-e', script], () => {
    // Best-effort native notification; ignore errors in headless sessions
  });
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON request body.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Builds the default macOS audio & notification callbacks:
 * - First `need_attention`: alarm sound + Spanish female voice + macOS notification banner
 * - Every 2 min reminder: alarm sound only + macOS notification banner
 * - `chat_communication`: subtle chime + macOS notification banner
 *
 * @param {{ voiceService?: VoiceService, notifyFn?: typeof showMacNotification }} [options]
 */
export function createDefaultAlertHandlers(options = {}) {
  const voiceService = options.voiceService || new VoiceService();
  const notifyFn = options.notifyFn || showMacNotification;

  return {
    voiceService,
    onInitialAttention(message) {
      const agentLabel = message.agent || 'Un agente';
      const spokenTitle = message.title ? `: ${message.title}` : '';
      const spokenText = `Atención. ${agentLabel} necesita tu respuesta${spokenTitle}`;

      notifyFn({
        title: `🔴 ${agentLabel} necesita atención`,
        subtitle: message.project || 'Need Attention',
        body: message.title || message.body,
      });

      if (voiceService.platform === 'darwin') {
        return voiceService
          .notify({
            sound: ALARM_SOUND,
            repeat: 2,
            volume: 1.2,
            text: spokenText,
            wait: false,
          })
          .catch(() => {});
      }
      return undefined;
    },

    onReminderAlarm(message) {
      const agentLabel = message.agent || 'Un agente';
      notifyFn({
        title: `⏰ Recordatorio: ${agentLabel}`,
        subtitle: `Alarma #${message.alarmCount || 2} · Need Attention`,
        body: message.title || message.body,
      });

      if (voiceService.platform === 'darwin') {
        return voiceService
          .playAlarm({
            sound: ALARM_SOUND,
            repeat: 2,
            volume: 1.2,
            intervalMs: 250,
            wait: false,
          })
          .catch(() => {});
      }
      return undefined;
    },

    onChatNotification(message) {
      const agentLabel = message.agent || 'Agente';
      const latestReply = message.replies?.[message.replies.length - 1];
      notifyFn({
        title: `💬 ${agentLabel}`,
        subtitle: message.project || 'Chat',
        body: latestReply?.sender === 'agent' ? latestReply.text : message.title,
      });

      if (voiceService.platform === 'darwin') {
        return voiceService
          .playAlarm({
            sound: CHAT_SOUND,
            repeat: 1,
            volume: 0.8,
            wait: false,
          })
          .catch(() => {});
      }
      return undefined;
    },
  };
}

/**
 * Creates a lightweight zero-dependency HTTP + SSE server for the Agent Inbox daemon.
 *
 * @param {{
 *   store?: InboxStore,
 *   storePath?: string,
 *   alarmIntervalMs?: number,
 *   voiceService?: VoiceService,
 *   notifyFn?: typeof showMacNotification,
 *   enableTimers?: boolean,
 * }} [options]
 */
export function createInboxDaemonServer(options = {}) {
  const alerts = createDefaultAlertHandlers({
    voiceService: options.voiceService,
    notifyFn: options.notifyFn,
  });

  const store =
    options.store
    || new InboxStore({
      storePath: options.storePath,
      alarmIntervalMs: options.alarmIntervalMs ?? DEFAULT_ALARM_INTERVAL_MS,
      enableTimers: options.enableTimers,
      onInitialAttention: alerts.onInitialAttention,
      onReminderAlarm: alerts.onReminderAlarm,
      onChatNotification: alerts.onChatNotification,
    });

  /** @type {Set<http.ServerResponse>} */
  const sseClients = new Set();

  const broadcastSse = (eventName, payload) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  store.on('change', (evt) => {
    broadcastSse('change', evt);
  });

  const keepAliveTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25_000);
  if (typeof keepAliveTimer.unref === 'function') {
    keepAliveTimer.unref();
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    try {
      // Health check
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'agent-inbox-daemon',
          pid: process.pid,
          summary: store.getSummary(),
        });
        return;
      }

      // Server-Sent Events stream for real-time native UI updates
      if (method === 'GET' && pathname === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        sseClients.add(res);
        const initFrame = `event: snapshot\ndata: ${JSON.stringify({
          summary: store.getSummary(),
          messages: store.listMessages(),
        })}\n\n`;
        res.write(initFrame);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      // List messages
      if (method === 'GET' && pathname === '/api/messages') {
        const category = parsedUrl.searchParams.get('category') || undefined;
        const status = parsedUrl.searchParams.get('status') || undefined;
        const agent = parsedUrl.searchParams.get('agent') || undefined;
        sendJson(res, 200, {
          summary: store.getSummary(),
          messages: store.listMessages({ category, status, agent }),
        });
        return;
      }

      // Create message
      if (method === 'POST' && pathname === '/api/messages') {
        const body = await readJsonBody(req);
        const message = store.createMessage(body);
        sendJson(res, 201, { message, summary: store.getSummary() });
        return;
      }

      // Silence all active alarms
      if (method === 'POST' && pathname === '/api/silence-all') {
        const result = store.silenceAllAlarms();
        alerts.voiceService.stopAudio();
        sendJson(res, 200, result);
        return;
      }

      // Stop currently playing audio immediately
      if (method === 'POST' && pathname === '/api/stop-audio') {
        const result = alerts.voiceService.stopAudio();
        sendJson(res, 200, result);
        return;
      }

      // Routes matching /api/messages/:id[/action]
      const msgMatch = pathname.match(/^\/api\/messages\/([^/]+)(?:\/([^/]+))?$/);
      if (msgMatch) {
        const id = decodeURIComponent(msgMatch[1]);
        const action = msgMatch[2] || '';

        if (!action && method === 'GET') {
          const message = store.getMessage(id);
          if (!message) {
            sendJson(res, 404, { error: `Message not found: ${id}` });
            return;
          }
          sendJson(res, 200, { message });
          return;
        }

        if (!action && method === 'PATCH') {
          const body = await readJsonBody(req);
          const message = store.updateMessage(id, body);
          sendJson(res, 200, { message, summary: store.getSummary() });
          return;
        }

        if (!action && method === 'DELETE') {
          const deleted = store.deleteMessage(id);
          if (!deleted) {
            sendJson(res, 404, { error: `Message not found: ${id}` });
            return;
          }
          sendJson(res, 200, { deleted: true, id, summary: store.getSummary() });
          return;
        }

        if (action === 'reply' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = store.addReply(id, body);
          if (result.reply.sender === 'user') {
            alerts.voiceService.stopAudio();
          }
          sendJson(res, 201, { ...result, summary: store.getSummary() });
          return;
        }

        if (action === 'wait' && method === 'GET') {
          const timeoutSec = Number(parsedUrl.searchParams.get('timeout') || 300);
          const timeoutMs = Number.isFinite(timeoutSec) ? Math.round(timeoutSec * 1000) : 300_000;
          const afterReplyId = parsedUrl.searchParams.get('afterReplyId') || undefined;
          const returnExisting = parsedUrl.searchParams.get('returnExisting') === 'true';
          const result = await store.waitForUserReply(id, {
            timeoutMs,
            afterReplyId,
            returnExisting,
          });
          sendJson(res, 200, result);
          return;
        }

        if (action === 'mute' && method === 'POST') {
          const body = await readJsonBody(req);
          const muted = body.muted !== undefined ? Boolean(body.muted) : true;
          const message = store.muteMessage(id, muted);
          if (muted) {
            alerts.voiceService.stopAudio();
          }
          sendJson(res, 200, { message, summary: store.getSummary() });
          return;
        }

        if (action === 'resolve' && method === 'POST') {
          const message = store.resolveMessage(id);
          sendJson(res, 200, { message, summary: store.getSummary() });
          return;
        }

        if (action === 'reopen' && method === 'POST') {
          const message = store.reopenMessage(id);
          sendJson(res, 200, { message, summary: store.getSummary() });
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (error) {
      const msg = error?.message || 'Internal server error';
      const status = msg.startsWith('Message not found') ? 404 : 400;
      sendJson(res, status, { error: msg });
    }
  });

  server.on('close', () => {
    clearInterval(keepAliveTimer);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    store.close();
  });

  return { server, store, voiceService: alerts.voiceService };
}

export function startInboxDaemon(options = {}) {
  const host = options.host || process.env.INBOX_HOST || DEFAULT_INBOX_HOST;
  const port = Number(options.port ?? process.env.INBOX_PORT ?? DEFAULT_INBOX_PORT);
  const { server, store, voiceService } = createInboxDaemonServer(options);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      resolve({
        server,
        store,
        voiceService,
        host,
        port: actualPort,
        baseUrl: `http://${host}:${actualPort}`,
      });
    });
  });
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  startInboxDaemon()
    .then(({ baseUrl, store }) => {
      process.stderr.write(
        `[agent-inbox] Daemon listening on ${baseUrl} (store: ${store.storePath}, alarm interval: ${store.alarmIntervalMs}ms)\n`,
      );
    })
    .catch((error) => {
      if (error?.code === 'EADDRINUSE') {
        process.stderr.write('[agent-inbox] Daemon is already running on the configured port.\n');
        process.exit(0);
      }
      process.stderr.write(`[agent-inbox] Fatal startup error: ${error?.stack || error?.message || error}\n`);
      process.exit(1);
    });
}
