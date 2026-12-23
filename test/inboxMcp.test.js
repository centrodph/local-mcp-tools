import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  INBOX_CATEGORIES,
  InboxStore,
  normalizeCategory,
} from '../src/inboxStore.js';
import {
  createDefaultAlertHandlers,
  startInboxDaemon,
} from '../src/inboxDaemon.js';
import { InboxClient } from '../src/inboxClient.js';
import { createInboxMcpServer } from '../src/mcp/inboxMcp.js';
import {
  buildStdioServerEntry,
  MCP_SERVERS,
  mergeMcpConfig,
  resolveServerDefinitions,
} from '../scripts/install-mcp.js';

function createTempStorePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-inbox-test-'));
  return {
    dir,
    storePath: path.join(dir, 'inbox-store.json'),
  };
}

describe('InboxStore categories, persistence & 2-min alarm scheduler', () => {
  test('normalizes supported categories and rejects unknown ones', () => {
    assert.equal(normalizeCategory('work_in_progress'), INBOX_CATEGORIES.WORK_IN_PROGRESS);
    assert.equal(normalizeCategory('wip'), INBOX_CATEGORIES.WORK_IN_PROGRESS);
    assert.equal(normalizeCategory('need_attention'), INBOX_CATEGORIES.NEED_ATTENTION);
    assert.equal(normalizeCategory('chat_communication'), INBOX_CATEGORIES.CHAT_COMMUNICATION);
    assert.throws(() => normalizeCategory('random_cat'), /Invalid category/);
  });

  test('triggers initial attention alert + repeating reminder alarms until user replies', async () => {
    const { dir, storePath } = createTempStorePath();
    const initialAlerts = [];
    const reminderAlerts = [];

    const store = new InboxStore({
      storePath,
      alarmIntervalMs: 550,
      onInitialAttention: (m) => initialAlerts.push(m),
      onReminderAlarm: (m) => reminderAlerts.push(m),
    });

    try {
      const wip = store.createMessage({
        agent: 'Cursor',
        category: 'work_in_progress',
        title: 'Compilando proyecto',
        body: 'Ejecutando tests unitarios',
      });
      assert.equal(wip.alarmCount, 0);
      assert.equal(initialAlerts.length, 0);

      const urgent = store.createMessage({
        agent: 'Antigravity',
        project: 'local-mcp-tools',
        category: 'need_attention',
        title: '¿Aprobar deploy a staging?',
        body: 'Todos los checks pasaron.',
      });
      assert.equal(urgent.alarmCount, 1);
      assert.equal(initialAlerts.length, 1);
      assert.equal(reminderAlerts.length, 0);

      // Wait for at least one periodic reminder to fire
      await new Promise((r) => setTimeout(r, 700));
      assert.ok(reminderAlerts.length >= 1, 'Expected at least 1 reminder alarm');
      assert.ok(store.getMessage(urgent.id).alarmCount >= 2);

      // User reply automatically silences repeating alarm
      const countBeforeReply = reminderAlerts.length;
      const { message: afterReply } = store.addReply(urgent.id, {
        sender: 'user',
        text: 'Sí, adelante con staging.',
      });
      assert.equal(afterReply.muted, true);
      assert.equal(afterReply.replies.length, 1);
      assert.equal(afterReply.replies[0].sender, 'user');

      await new Promise((r) => setTimeout(r, 650));
      assert.equal(reminderAlerts.length, countBeforeReply, 'Alarm must stop after user replies');

      // Persisted to disk cleanly
      const reloaded = new InboxStore({ storePath, enableTimers: false });
      assert.equal(reloaded.listMessages().length, 2);
      assert.equal(reloaded.getMessage(urgent.id).replies[0].text, 'Sí, adelante con staging.');
      reloaded.close();
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('default alert handlers play alarm + Spanish voice on first attention, and alarm-only on reminders', async () => {
    const calls = [];
    const fakeVoice = {
      platform: 'darwin',
      async notify(opts) {
        calls.push({ method: 'notify', opts });
      },
      async playAlarm(opts) {
        calls.push({ method: 'playAlarm', opts });
      },
      stopAudio() {
        calls.push({ method: 'stopAudio' });
      },
    };
    const banners = [];
    const handlers = createDefaultAlertHandlers({
      voiceService: fakeVoice,
      notifyFn: (payload) => banners.push(payload),
    });

    const msg = {
      agent: 'Claude',
      project: 'backend',
      title: 'Confirma migración de base de datos',
      body: 'Se agregarán 2 índices.',
      alarmCount: 1,
    };

    await handlers.onInitialAttention(msg);
    assert.equal(calls[0].method, 'notify');
    assert.match(calls[0].opts.text, /Atención\. Claude necesita tu respuesta/);
    assert.equal(banners.length, 1);

    await handlers.onReminderAlarm({ ...msg, alarmCount: 2 });
    assert.equal(calls[1].method, 'playAlarm');
    assert.equal(calls[1].opts.repeat, 2);
    assert.equal(banners.length, 2);
  });
});

describe('Agent Inbox Daemon + tool-inbox MCP integration', () => {
  test('supports send_message with wait_for_reply, update_message, reply_message, and list/get over MCP', async () => {
    const { dir, storePath } = createTempStorePath();
    const fakeVoice = {
      platform: 'linux', // skip actual macOS audio in automated tests
      stopAudio() {
        return { stoppedCurrent: false, clearedQueued: 0 };
      },
    };

    const daemon = await startInboxDaemon({
      port: 0,
      storePath,
      voiceService: fakeVoice,
      notifyFn: () => {},
      enableTimers: false,
    });

    const inboxClient = new InboxClient({ baseUrl: daemon.baseUrl, autoStart: false });
    const mcpServer = createInboxMcpServer({ inboxClient });
    const mcpClient = new Client({ name: 'test-inbox-agent', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      mcpServer.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);

    try {
      const { tools } = await mcpClient.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        [
          'inbox_get_message',
          'inbox_list_messages',
          'inbox_reply_message',
          'inbox_send_message',
          'inbox_update_message',
          'inbox_wait_for_reply',
        ],
      );

      // 1. Agent sends a work_in_progress update (non-blocking)
      const wipRes = await mcpClient.callTool({
        name: 'inbox_send_message',
        arguments: {
          agent: 'Antigravity',
          project: 'local-mcp-tools',
          category: 'work_in_progress',
          title: 'Ejecutando migración',
          body: 'Paso 1 de 3 en curso.',
        },
      });
      const wipData = JSON.parse(wipRes.content[0].text);
      assert.equal(wipData.message.category, 'work_in_progress');
      assert.equal(wipData.summary.workInProgressOpen, 1);

      // 2. Agent escalates it to need_attention via inbox_update_message
      const escRes = await mcpClient.callTool({
        name: 'inbox_update_message',
        arguments: {
          message_id: wipData.message.id,
          category: 'need_attention',
          title: 'Necesito confirmación antes de borrar índice',
        },
      });
      const escData = JSON.parse(escRes.content[0].text);
      assert.equal(escData.message.category, 'need_attention');
      assert.equal(escData.summary.activeAlarms, 1);

      // 3. Agent waits for user reply while user responds via daemon HTTP API (like the Swift app does)
      const waitPromise = mcpClient.callTool({
        name: 'inbox_wait_for_reply',
        arguments: {
          message_id: wipData.message.id,
          timeout_seconds: 10,
        },
      });

      await new Promise((r) => setTimeout(r, 40));
      const userPost = await fetch(`${daemon.baseUrl}/api/messages/${wipData.message.id}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sender: 'user', text: 'Aprobado, borra el índice.' }),
      });
      assert.equal(userPost.status, 201);

      const waitRes = await waitPromise;
      const waitData = JSON.parse(waitRes.content[0].text);
      assert.equal(waitData.timedOut, false);
      assert.equal(waitData.reply.sender, 'user');
      assert.equal(waitData.reply.text, 'Aprobado, borra el índice.');
      assert.equal(waitData.message.muted, true);

      // 4. Agent follows up and lists messages
      await mcpClient.callTool({
        name: 'inbox_reply_message',
        arguments: {
          message_id: wipData.message.id,
          text: 'Perfecto, procedo ahora mismo.',
        },
      });

      const listRes = await mcpClient.callTool({
        name: 'inbox_list_messages',
        arguments: { status: 'open' },
      });
      const listData = JSON.parse(listRes.content[0].text);
      assert.equal(listData.messages.length, 1);
      assert.equal(listData.messages[0].replies.length, 2);
    } finally {
      await mcpClient.close();
      await mcpServer.close();
      await new Promise((resolve) => daemon.server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Installer Inbox MCP support', () => {
  test('resolves inbox and all server definitions and preserves existing MCP entries', () => {
    assert.deepEqual(resolveServerDefinitions('inbox').map((s) => s.defaultName), ['tool-inbox']);
    assert.deepEqual(
      resolveServerDefinitions('all').map((s) => s.defaultName),
      ['tool-jira', 'tool-bitbucket', 'tool-snyk', 'tool-voice', 'tool-inbox'],
    );

    const existing = {
      mcpServers: {
        'tool-voice': { command: '/usr/bin/node', args: ['/repo/src/voiceMcpServer.js'] },
      },
    };
    const inboxEntry = buildStdioServerEntry({
      projectRoot: '/repo',
      nodePath: '/usr/bin/node',
      scriptRelativePath: MCP_SERVERS.inbox.scriptRelativePath,
    });
    const merged = mergeMcpConfig(existing, 'tool-inbox', inboxEntry);
    assert.ok(merged.mcpServers['tool-voice']);
    assert.deepEqual(merged.mcpServers['tool-inbox'], {
      command: '/usr/bin/node',
      args: ['/repo/src/inboxMcpServer.js'],
    });
  });
});
