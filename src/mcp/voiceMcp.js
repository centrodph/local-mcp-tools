import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
  DEFAULT_ALARM_SOUND,
  DEFAULT_NOTIFY_SOUND,
  DEFAULT_SPANISH_VOICE,
  VoiceService,
} from '../voiceService.js';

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

/**
 * Creates a configured MCP server (`tool-voice`) for native macOS Spanish voice
 * synthesis (`say`) and alarm/notification sound playback (`afplay`).
 *
 * @param {{ voiceService?: VoiceService }} [dependencies]
 * @returns {McpServer}
 */
export function createVoiceMcpServer(dependencies = {}) {
  const voiceService = dependencies.voiceService || new VoiceService();

  const server = new McpServer({
    name: 'tool-voice',
    version: '1.0.0',
  });

  server.registerTool(
    'speak',
    {
      title: 'Speak Aloud (Spanish Only — Female Voice)',
      description:
        'Speaks a message aloud on the local Mac using native macOS text-to-speech (`say`) with a Spanish female voice (Paulina / Mónica). ALWAYS write the message in Spanish (español) and omit `voice` to keep the Spanish female voice. Do not switch to English or another voice unless the user explicitly asks for it. Messages are serialized across all processes so two messages never overlap.',
      inputSchema: {
        text: z
          .string()
          .min(1)
          .describe('The text to speak aloud. MUST be in natural, concise Spanish (español).'),
        voice: z
          .string()
          .optional()
          .describe(`Optional macOS voice name. Omit to keep the default Spanish female voice ("${DEFAULT_SPANISH_VOICE}") unless the user explicitly asks for another voice.`),
        rate: z
          .number()
          .min(80)
          .max(400)
          .optional()
          .describe('Optional speaking speed in words per minute (80-400). Omit for natural default speed.'),
        wait: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, waits until the speech finishes before returning. Defaults to false (plays in background queue).'),
        interrupt: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, stops any currently playing audio and clears the queue before speaking.'),
      },
    },
    safeTool(async ({ text, voice, rate, wait, interrupt }) => {
      const result = await voiceService.speak({ text, voice, rate, wait, interrupt });
      return jsonResult(result);
    }),
  );

  server.registerTool(
    'play_alarm',
    {
      title: 'Play Alarm / Sound',
      description:
        'Plays a native macOS system alert sound (e.g. Glass, Ping, Hero, Sosumi, Submarine, Basso, Funk) or a custom local audio file using `afplay`. Useful for alarms, reminders, or signaling completion/errors.',
      inputSchema: {
        sound: z
          .string()
          .optional()
          .describe(`macOS system sound name (default "${DEFAULT_ALARM_SOUND}") or absolute path to an audio file (.aiff/.mp3/.wav/.m4a).`),
        repeat: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .default(1)
          .describe('How many times to repeat the alarm sound (1-10, default 1).'),
        volume: z
          .number()
          .min(0.1)
          .max(2)
          .optional()
          .default(1)
          .describe('Playback volume multiplier (0.1 to 2.0, default 1.0).'),
        intervalMs: z
          .number()
          .int()
          .min(0)
          .max(5000)
          .optional()
          .default(250)
          .describe('Pause in milliseconds between repeats (0-5000, default 250).'),
        wait: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, waits until playback finishes before returning. Defaults to false.'),
        interrupt: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, stops any currently playing audio before playing the alarm.'),
      },
    },
    safeTool(async ({ sound, repeat, volume, intervalMs, wait, interrupt }) => {
      const result = await voiceService.playAlarm({
        sound,
        repeat,
        volume,
        intervalMs,
        wait,
        interrupt,
      });
      return jsonResult(result);
    }),
  );

  server.registerTool(
    'notify',
    {
      title: 'Play Sound + Speak (Spanish Only — Female Voice)',
      description:
        'Plays a short macOS attention sound followed immediately by speaking a message aloud using a Spanish female voice (Paulina / Mónica). ALWAYS write the message in Spanish (español) and omit `voice` unless the user explicitly asks for another language or voice. Serialized across processes so notifications never overlap.',
      inputSchema: {
        text: z
          .string()
          .min(1)
          .describe('The spoken notification message. MUST be in natural, concise Spanish (español).'),
        sound: z
          .string()
          .optional()
          .describe(`Attention sound name (default "${DEFAULT_NOTIFY_SOUND}") or audio file path.`),
        voice: z
          .string()
          .optional()
          .describe(`Optional macOS voice name. Omit to keep the default Spanish female voice ("${DEFAULT_SPANISH_VOICE}") unless the user explicitly asks for another voice.`),
        rate: z
          .number()
          .min(80)
          .max(400)
          .optional()
          .describe('Optional speaking speed in words per minute (80-400).'),
        repeat: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .default(1)
          .describe('How many times to chime before speaking (1-10, default 1).'),
        volume: z
          .number()
          .min(0.1)
          .max(2)
          .optional()
          .default(1)
          .describe('Chime volume multiplier (0.1 to 2.0, default 1.0).'),
        wait: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, waits until both the chime and speech finish.'),
        interrupt: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, stops any currently playing audio before notifying.'),
      },
    },
    safeTool(async ({ text, sound, voice, rate, repeat, volume, wait, interrupt }) => {
      const result = await voiceService.notify({
        text,
        sound,
        voice,
        rate,
        repeat,
        volume,
        wait,
        interrupt,
      });
      return jsonResult(result);
    }),
  );

  server.registerTool(
    'stop_audio',
    {
      title: 'Stop Audio',
      description: 'Immediately stops any currently playing voice or alarm and clears all queued audio.',
      inputSchema: {},
    },
    safeTool(async () => {
      const result = voiceService.stopAudio();
      return jsonResult(result);
    }),
  );

  server.registerTool(
    'list_voices',
    {
      title: 'List macOS Voices',
      description: 'Lists available macOS text-to-speech voices. Defaults to Spanish voices ("es"); pass "all" to see every installed voice.',
      inputSchema: {
        language: z
          .string()
          .optional()
          .default('es')
          .describe('Language prefix filter (e.g. "es", "en", or "all"). Defaults to "es".'),
      },
    },
    safeTool(async ({ language }) => {
      const voices = await voiceService.listVoices({ language });
      const defaultVoice = await voiceService.resolveVoice();
      return jsonResult({
        defaultVoice,
        language,
        count: voices.length,
        voices,
      });
    }),
  );

  server.registerTool(
    'list_sounds',
    {
      title: 'List System Alarm Sounds',
      description: 'Lists available native macOS system alarm/notification sounds in /System/Library/Sounds.',
      inputSchema: {},
    },
    safeTool(async () => {
      const sounds = voiceService.listSounds();
      return jsonResult({
        defaultAlarmSound: voiceService.defaultSound,
        defaultNotifySound: DEFAULT_NOTIFY_SOUND,
        count: sounds.length,
        sounds,
      });
    }),
  );

  return server;
}

/**
 * Registers a stateless Streamable HTTP MCP endpoint (`/mcp/voice`) on an Express app.
 * @param {import('express').Express} app
 * @param {{ voiceService?: VoiceService }} [dependencies]
 */
export function registerVoiceMcpHttpRoute(app, dependencies = {}) {
  const sharedVoiceService = dependencies.voiceService || new VoiceService();

  app.post('/mcp/voice', async (req, res) => {
    const server = createVoiceMcpServer({ voiceService: sharedVoiceService });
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
          error: { code: -32603, message: error?.message || 'Internal Voice MCP server error' },
          id: null,
        });
      }
    }
  });

  app.get('/mcp/voice', (req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. Use POST /mcp/voice for stateless Streamable HTTP MCP requests.' },
      id: null,
    });
  });

  app.delete('/mcp/voice', (req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  });
}
