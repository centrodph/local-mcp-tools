import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  parseSayVoicesOutput,
  pickSpanishVoice,
  VoiceService,
} from '../src/voiceService.js';
import { createVoiceMcpServer } from '../src/mcp/voiceMcp.js';
import {
  buildHttpServerEntry,
  buildStdioServerEntry,
  MCP_SERVERS,
  mergeMcpConfig,
  parseArgs,
  resolveServerDefinitions,
  resolveTargets,
} from '../scripts/install-mcp.js';

const SAMPLE_SAY_VOICES = `
Samantha            en_US    # Hello, my name is Samantha.
Mónica              es_ES    # ¡Hola! Me llamo Mónica.
Paulina             es_MX    # ¡Hola! Me llamo Paulina.
Eddy (Spanish (Spain)) es_ES    # ¡Hola! Me llamo Eddy.
`;

function createTempSoundsDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-mcp-sounds-'));
  fs.writeFileSync(path.join(dir, 'Glass.aiff'), 'fake');
  fs.writeFileSync(path.join(dir, 'Ping.aiff'), 'fake');
  fs.writeFileSync(path.join(dir, 'Sosumi.aiff'), 'fake');
  return dir;
}

function createFakeSpawn(calls, { manualFinish = false } = {}) {
  const children = [];
  const spawnFn = (command, args) => {
    const child = new EventEmitter();
    child.killed = false;
    child.kill = (signal = 'SIGTERM') => {
      child.killed = true;
      queueMicrotask(() => child.emit('close', null, signal));
    };
    calls.push({ command, args, child });
    children.push(child);
    if (!manualFinish) {
      queueMicrotask(() => child.emit('close', 0, null));
    }
    return child;
  };
  return { spawnFn, children };
}

describe('voiceService helpers', () => {
  test('parses macOS say -v ? output and picks preferred Spanish voice', () => {
    const voices = parseSayVoicesOutput(SAMPLE_SAY_VOICES);
    assert.equal(voices.length, 4);
    assert.equal(voices[1].name, 'Mónica');
    assert.equal(voices[1].locale, 'es_ES');
    assert.equal(voices[2].name, 'Paulina');
    assert.equal(voices[2].locale, 'es_MX');

    assert.equal(pickSpanishVoice(voices), 'Paulina');
    assert.equal(pickSpanishVoice(voices, 'Mónica'), 'Mónica');
    assert.equal(
      pickSpanishVoice([
        { name: 'Flo (Spanish (Mexico))', locale: 'es_MX' },
        { name: 'Paulina (Spanish (Mexico))', locale: 'es_MX' },
      ]),
      'Paulina (Spanish (Mexico))',
    );
    assert.equal(
      pickSpanishVoice([{ name: 'Jorge', locale: 'es_ES' }], 'Paulina'),
      'Jorge',
    );
  });
});

describe('VoiceService playback & queue', () => {
  test('speaks in Spanish by default and plays alarms with repeats', async () => {
    const soundsDir = createTempSoundsDir();
    const calls = [];
    const { spawnFn } = createFakeSpawn(calls);

    const service = new VoiceService({
      platform: 'darwin',
      soundsDir,
      spawnFn,
      execFileFn: async () => ({ stdout: SAMPLE_SAY_VOICES }),
      sleepFn: async () => {},
    });

    try {
      const speakRes = await service.speak({
        text: 'Hola, terminé de compilar el proyecto.',
        rate: 190,
        wait: true,
      });
      assert.equal(speakRes.status, 'completed');
      assert.equal(speakRes.voice, 'Paulina');
      assert.equal(speakRes.rate, 190);
      assert.deepEqual(calls[0].command, 'say');
      assert.deepEqual(calls[0].args, ['-v', 'Paulina', '-r', '190', 'Hola, terminé de compilar el proyecto.']);

      const alarmRes = await service.playAlarm({
        sound: 'sosumi',
        repeat: 2,
        volume: 1.5,
        intervalMs: 100,
        wait: true,
      });
      assert.equal(alarmRes.status, 'completed');
      assert.equal(alarmRes.sound, 'Sosumi');
      assert.equal(calls.length, 3);
      assert.equal(calls[1].command, 'afplay');
      assert.deepEqual(calls[1].args, ['-v', '1.5', path.join(soundsDir, 'Sosumi.aiff')]);
      assert.equal(calls[2].command, 'afplay');
    } finally {
      fs.rmSync(soundsDir, { recursive: true, force: true });
    }
  });

  test('notify plays chime then speaks in order, and stopAudio cancels active + queued items', async () => {
    const soundsDir = createTempSoundsDir();
    const calls = [];
    const { spawnFn } = createFakeSpawn(calls, { manualFinish: true });

    const service = new VoiceService({
      platform: 'darwin',
      soundsDir,
      spawnFn,
      execFileFn: async () => ({ stdout: SAMPLE_SAY_VOICES }),
      sleepFn: async () => {},
    });

    try {
      const firstPromise = service.speak({ text: 'Primer mensaje', wait: true });
      const secondPromise = service.speak({ text: 'Segundo mensaje', wait: true });

      // Wait a tick for the first process to spawn
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(calls.length, 1);
      assert.equal(calls[0].command, 'say');

      const stopRes = service.stopAudio();
      assert.equal(stopRes.stoppedCurrent, true);
      assert.equal(stopRes.clearedQueued, 1);

      const [firstOut, secondOut] = await Promise.all([firstPromise, secondPromise]);
      assert.equal(firstOut.status, 'cancelled');
      assert.equal(secondOut.status, 'cancelled');
    } finally {
      fs.rmSync(soundsDir, { recursive: true, force: true });
    }
  });

  test('rejects non-macOS platforms cleanly', async () => {
    const service = new VoiceService({ platform: 'linux' });
    await assert.rejects(() => service.speak({ text: 'Hola' }), /Native macOS audio requires darwin/);
  });

  test('serializes playback across independent VoiceService instances via cross-process lock', async () => {
    const lockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-mcp-lock-test-'));
    const lockPath = path.join(lockRoot, 'audio.lock');
    const timeline = [];
    const activeChildren = {};

    const makeSpawn = (label) => (command, args) => {
      const child = new EventEmitter();
      child.kill = () => queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      timeline.push(`start:${label}:${args[args.length - 1]}`);
      activeChildren[label] = child;
      return child;
    };

    const serviceA = new VoiceService({
      platform: 'darwin',
      lockPath,
      lockPollMs: 15,
      spawnFn: makeSpawn('A'),
      execFileFn: async () => ({ stdout: SAMPLE_SAY_VOICES }),
    });
    const serviceB = new VoiceService({
      platform: 'darwin',
      lockPath,
      lockPollMs: 15,
      spawnFn: makeSpawn('B'),
      execFileFn: async () => ({ stdout: SAMPLE_SAY_VOICES }),
    });

    try {
      const pA = serviceA.speak({ text: 'Mensaje A', wait: true });
      // Wait for A to acquire lock and start
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(timeline, ['start:A:Mensaje A']);

      // Start B while A is still speaking — B must wait for the lock
      const pB = serviceB.speak({ text: 'Mensaje B', wait: true });
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(timeline, ['start:A:Mensaje A']);
      assert.equal(activeChildren.B, undefined);

      // Finish A -> B should automatically acquire lock and start
      timeline.push('end:A');
      activeChildren.A.emit('close', 0, null);
      await pA;

      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(timeline, ['start:A:Mensaje A', 'end:A', 'start:B:Mensaje B']);

      timeline.push('end:B');
      activeChildren.B.emit('close', 0, null);
      await pB;

      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      fs.rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('recovers automatically from a stale cross-process lock left by a dead PID', async () => {
    const lockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-mcp-stale-test-'));
    const lockPath = path.join(lockRoot, 'audio.lock');
    fs.mkdirSync(lockPath);
    fs.writeFileSync(
      path.join(lockPath, 'owner.json'),
      JSON.stringify({ pid: 99999999, ownerId: 'dead-owner', acquiredAt: Date.now(), heartbeatAt: Date.now() }),
      'utf8',
    );

    const calls = [];
    const { spawnFn } = createFakeSpawn(calls);
    const service = new VoiceService({
      platform: 'darwin',
      lockPath,
      lockPollMs: 15,
      spawnFn,
      execFileFn: async () => ({ stdout: SAMPLE_SAY_VOICES }),
    });

    try {
      const res = await service.speak({ text: 'Recuperado', wait: true });
      assert.equal(res.status, 'completed');
      assert.equal(calls.length, 1);
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      fs.rmSync(lockRoot, { recursive: true, force: true });
    }
  });
});

describe('Voice MCP server over InMemoryTransport', () => {
  test('exposes all tools and executes speak, play_alarm, notify, list_voices, list_sounds, stop_audio', async () => {
    const soundsDir = createTempSoundsDir();
    const calls = [];
    const { spawnFn } = createFakeSpawn(calls);

    const voiceService = new VoiceService({
      platform: 'darwin',
      soundsDir,
      spawnFn,
      execFileFn: async () => ({ stdout: SAMPLE_SAY_VOICES }),
      sleepFn: async () => {},
    });

    const server = createVoiceMcpServer({ voiceService });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        'list_sounds',
        'list_voices',
        'notify',
        'play_alarm',
        'speak',
        'stop_audio',
      ]);

      const voicesRes = await client.callTool({ name: 'list_voices', arguments: {} });
      const voicesJson = JSON.parse(voicesRes.content[0].text);
      assert.equal(voicesJson.defaultVoice, 'Paulina');
      assert.equal(voicesJson.count, 3);

      const soundsRes = await client.callTool({ name: 'list_sounds', arguments: {} });
      const soundsJson = JSON.parse(soundsRes.content[0].text);
      assert.equal(soundsJson.count, 3);

      const notifyRes = await client.callTool({
        name: 'notify',
        arguments: { text: 'Atención, revisión lista.', sound: 'Ping', wait: true },
      });
      const notifyJson = JSON.parse(notifyRes.content[0].text);
      assert.equal(notifyJson.status, 'completed');
      assert.equal(notifyJson.sound, 'Ping');
      assert.equal(notifyJson.voice, 'Paulina');
      assert.equal(calls[0].command, 'afplay');
      assert.equal(calls[1].command, 'say');

      const stopRes = await client.callTool({ name: 'stop_audio', arguments: {} });
      const stopJson = JSON.parse(stopRes.content[0].text);
      assert.equal(stopJson.stoppedCurrent, false);
    } finally {
      await client.close();
      await server.close();
      fs.rmSync(soundsDir, { recursive: true, force: true });
    }
  });
});

describe('Installer Voice MCP support', () => {
  test('resolves voice and all server definitions and preserves existing MCP entries', () => {
    assert.deepEqual(resolveServerDefinitions('voice').map((s) => s.defaultName), ['tool-voice']);
    assert.deepEqual(
      resolveServerDefinitions('all').map((s) => s.defaultName),
      ['tool-jira', 'tool-bitbucket', 'tool-snyk', 'tool-voice', 'tool-inbox'],
    );

    const existing = {
      mcpServers: {
        'tool-jira': { command: '/usr/bin/node', args: ['/repo/src/mcpServer.js'] },
      },
    };
    const voiceEntry = buildStdioServerEntry({
      projectRoot: '/repo',
      nodePath: '/usr/bin/node',
      scriptRelativePath: MCP_SERVERS.voice.scriptRelativePath,
    });
    const merged = mergeMcpConfig(existing, 'tool-voice', voiceEntry);
    assert.ok(merged.mcpServers['tool-jira']);
    assert.deepEqual(merged.mcpServers['tool-voice'], {
      command: '/usr/bin/node',
      args: ['/repo/src/voiceMcpServer.js'],
    });
  });

  test('supports Copilot CLI and Claude Code / Claude Desktop client targets and formats', () => {
    const copilotTargets = resolveTargets({ ...parseArgs(['--copilot']), homeDir: '/Users/dev' });
    assert.equal(copilotTargets.length, 1);
    assert.equal(copilotTargets[0].path, '/Users/dev/.copilot/mcp-config.json');
    assert.equal(copilotTargets[0].format, 'copilot');

    const copilotEntry = buildStdioServerEntry({
      projectRoot: '/repo',
      nodePath: '/usr/bin/node',
      scriptRelativePath: MCP_SERVERS.voice.scriptRelativePath,
      format: 'copilot',
    });
    assert.deepEqual(copilotEntry, {
      type: 'local',
      command: '/usr/bin/node',
      args: ['/repo/src/voiceMcpServer.js'],
      tools: ['*'],
    });

    const claudeTargets = resolveTargets({
      ...parseArgs(['--claude']),
      homeDir: '/Users/dev',
      platform: 'darwin',
    });
    assert.deepEqual(
      claudeTargets.map((t) => ({ path: t.path, format: t.format })),
      [
        { path: '/Users/dev/.claude.json', format: 'claude-code' },
        { path: '/Users/dev/Library/Application Support/Claude/claude_desktop_config.json', format: 'standard' },
      ],
    );

    const claudeCodeEntry = buildStdioServerEntry({
      projectRoot: '/repo',
      nodePath: '/usr/bin/node',
      scriptRelativePath: MCP_SERVERS.voice.scriptRelativePath,
      format: 'claude-code',
    });
    assert.deepEqual(claudeCodeEntry, {
      type: 'stdio',
      command: '/usr/bin/node',
      args: ['/repo/src/voiceMcpServer.js'],
    });

    assert.deepEqual(
      buildHttpServerEntry({ url: 'http://localhost:3099/mcp/voice', format: 'copilot' }),
      { type: 'http', url: 'http://localhost:3099/mcp/voice', tools: ['*'] },
    );
  });
});
