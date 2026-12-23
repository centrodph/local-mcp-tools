import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { InboxClient } from '../inboxClient.js';
import { INBOX_CATEGORIES, VALID_CATEGORIES, VALID_STATUSES } from '../inboxStore.js';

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

const CategoryEnum = z.enum(VALID_CATEGORIES);
const StatusEnum = z.enum(VALID_STATUSES);

/**
 * Creates a configured MCP server (`tool-inbox`) that allows AI agents to send
 * categorized messages (`work_in_progress`, `need_attention`, `chat_communication`)
 * to the native macOS Agent Inbox app and receive user replies.
 *
 * @param {{ inboxClient?: InboxClient }} [dependencies]
 * @returns {McpServer}
 */
export function createInboxMcpServer(dependencies = {}) {
  const client = dependencies.inboxClient || new InboxClient();

  const server = new McpServer({
    name: 'tool-inbox',
    version: '1.0.0',
  });

  server.registerTool(
    'inbox_send_message',
    {
      title: 'Send Message to User Inbox',
      description:
        'Sends a message to the user\'s native macOS Agent Inbox app. Categories: '
        + '`work_in_progress` (silent background status update), '
        + '`need_attention` (plays an alarm sound + Spanish female voice immediately, then repeats the alarm sound every 2 minutes until the user replies or silences it), '
        + '`chat_communication` (normal message/conversation with subtle chime). '
        + 'Write clear, concise Spanish messages by default. Set `wait_for_reply: true` if you need to pause and receive the user\'s reply directly.',
      inputSchema: {
        agent: z
          .string()
          .min(1)
          .describe('Short identifier for the agent sending the message (e.g. "Cursor", "Antigravity", "Claude", "Copilot", or task name).'),
        category: CategoryEnum.describe(
          'Message category: "work_in_progress", "need_attention" (triggers 2-min repeating alarm), or "chat_communication".',
        ),
        title: z
          .string()
          .min(1)
          .describe('Short headline shown in the macOS Menu Bar app and notification (in Spanish by default).'),
        body: z
          .string()
          .optional()
          .default('')
          .describe('Detailed message body, context, or specific question for the user.'),
        project: z
          .string()
          .optional()
          .default('')
          .describe('Optional project or workspace name (e.g. "gv-utils", "local-mcp-tools").'),
        wait_for_reply: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, waits until the user replies in the native macOS Inbox app and returns their reply.'),
        timeout_seconds: z
          .number()
          .int()
          .min(5)
          .max(3600)
          .optional()
          .default(300)
          .describe('Maximum seconds to wait when `wait_for_reply` is true (default 300).'),
      },
    },
    safeTool(async ({ agent, category, title, body, project, wait_for_reply, timeout_seconds }) => {
      const created = await client.createMessage({
        agent,
        project,
        category,
        title,
        body,
      });

      if (!wait_for_reply) {
        return jsonResult({
          message: created.message,
          summary: created.summary,
        });
      }

      const waited = await client.waitForUserReply(created.message.id, {
        timeoutSeconds: timeout_seconds,
      });

      return jsonResult({
        message: waited.message || created.message,
        timedOut: waited.timedOut,
        userReply: waited.reply,
      });
    }),
  );

  server.registerTool(
    'inbox_update_message',
    {
      title: 'Update Inbox Message',
      description:
        'Updates an existing inbox message (for example, moving a `work_in_progress` item to `need_attention` when blocked, or to `resolved` when finished).',
      inputSchema: {
        message_id: z.string().min(1).describe('ID of the message returned by inbox_send_message.'),
        category: CategoryEnum.optional().describe('New category ("work_in_progress", "need_attention", "chat_communication").'),
        status: StatusEnum.optional().describe('New status ("open" or "resolved").'),
        title: z.string().min(1).optional().describe('Updated short headline.'),
        body: z.string().optional().describe('Updated body text.'),
        muted: z.boolean().optional().describe('Set true to silence alarms for this message.'),
      },
    },
    safeTool(async ({ message_id, category, status, title, body, muted }) => {
      const patch = {};
      if (category !== undefined) patch.category = category;
      if (status !== undefined) patch.status = status;
      if (title !== undefined) patch.title = title;
      if (body !== undefined) patch.body = body;
      if (muted !== undefined) patch.muted = muted;

      const updated = await client.updateMessage(message_id, patch);
      return jsonResult(updated);
    }),
  );

  server.registerTool(
    'inbox_reply_message',
    {
      title: 'Post Follow-up Reply in Thread',
      description:
        'Appends a follow-up agent message to an existing inbox thread. Optionally re-triggers `need_attention` alarms or waits for the user\'s next reply.',
      inputSchema: {
        message_id: z.string().min(1).describe('ID of the existing thread.'),
        text: z.string().min(1).describe('Follow-up message text from the agent (in Spanish by default).'),
        need_attention: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, switches the thread to `need_attention` and starts the 2-minute alarm.'),
        wait_for_reply: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, waits for the user\'s next reply after posting this follow-up.'),
        timeout_seconds: z
          .number()
          .int()
          .min(5)
          .max(3600)
          .optional()
          .default(300)
          .describe('Maximum seconds to wait when `wait_for_reply` is true (default 300).'),
      },
    },
    safeTool(async ({ message_id, text, need_attention, wait_for_reply, timeout_seconds }) => {
      const posted = await client.addReply(message_id, {
        sender: 'agent',
        text,
        retriggerAttention: need_attention,
      });

      if (!wait_for_reply) {
        return jsonResult(posted);
      }

      const waited = await client.waitForUserReply(message_id, {
        timeoutSeconds: timeout_seconds,
        afterReplyId: posted.reply.id,
      });

      return jsonResult({
        message: waited.message || posted.message,
        agentReply: posted.reply,
        timedOut: waited.timedOut,
        userReply: waited.reply,
      });
    }),
  );

  server.registerTool(
    'inbox_wait_for_reply',
    {
      title: 'Wait for User Reply',
      description:
        'Waits (long-polling) for the user to reply to an existing inbox message from the macOS Agent Inbox app.',
      inputSchema: {
        message_id: z.string().min(1).describe('ID of the message to wait on.'),
        after_reply_id: z
          .string()
          .optional()
          .describe('Optional reply ID to wait strictly for user replies newer than this ID.'),
        return_existing: z
          .boolean()
          .optional()
          .default(true)
          .describe('If true and no `after_reply_id` is provided, immediately returns the latest user reply if one already exists.'),
        timeout_seconds: z
          .number()
          .int()
          .min(5)
          .max(3600)
          .optional()
          .default(300)
          .describe('Maximum seconds to wait (default 300).'),
      },
    },
    safeTool(async ({ message_id, after_reply_id, return_existing, timeout_seconds }) => {
      const waited = await client.waitForUserReply(message_id, {
        timeoutSeconds: timeout_seconds,
        afterReplyId: after_reply_id,
        returnExisting: return_existing,
      });
      return jsonResult(waited);
    }),
  );

  server.registerTool(
    'inbox_list_messages',
    {
      title: 'List Inbox Messages',
      description:
        'Lists agent inbox messages and user replies, optionally filtered by category, status, or agent name.',
      inputSchema: {
        category: CategoryEnum.optional().describe('Filter by category.'),
        status: StatusEnum.optional().describe('Filter by status ("open" or "resolved").'),
        agent: z.string().optional().describe('Filter by agent name substring.'),
      },
    },
    safeTool(async ({ category, status, agent }) => {
      const res = await client.listMessages({ category, status, agent });
      return jsonResult(res);
    }),
  );

  server.registerTool(
    'inbox_get_message',
    {
      title: 'Get Inbox Message Thread',
      description: 'Retrieves a single inbox message thread with all replies and alarm status.',
      inputSchema: {
        message_id: z.string().min(1).describe('ID of the message.'),
      },
    },
    safeTool(async ({ message_id }) => {
      const res = await client.getMessage(message_id);
      return jsonResult(res);
    }),
  );

  return server;
}

export { INBOX_CATEGORIES };
