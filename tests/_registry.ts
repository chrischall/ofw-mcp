import type { McpServer } from '@modelcontextprotocol/server';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';
import { registerUserTools } from '../src/tools/user.js';
import { registerMessageTools } from '../src/tools/messages.js';
import { registerCalendarTools } from '../src/tools/calendar.js';
import { registerExpenseTools } from '../src/tools/expenses.js';
import { registerJournalTools } from '../src/tools/journal.js';
import { registerDecisionTools } from '../src/tools/decisions.js';
import { NodeAttachmentIO } from '../src/tools/attachments.js';
import type { CacheStore } from '../src/cache/store.js';
import type { OFWClient } from '../src/client.js';

/**
 * Register every registrar on `server`, as `runMcp` does. The roster is read
 * by REGISTERING, not by scanning source: a grep for `registerTool('name'`
 * misses a name on a continuation line and the healthcheck, which a shared
 * mcp-utils registrar adds. Neither the client, the cache nor the attachment
 * IO is touched by registration, so stubs keep these tests off the network
 * and the disk. Registration is gated by OFW_WRITE_MODE / OFW_EXPENSE_*, so
 * callers set the full surface first.
 */
export function registerAllTools(
  server: McpServer,
  client: OFWClient = {} as OFWClient,
  cacheProvider: () => CacheStore = () => ({}) as CacheStore,
): void {
  registerHealthcheckTools(server, client);
  registerUserTools(server, client);
  registerMessageTools(server, client, cacheProvider, new NodeAttachmentIO());
  registerCalendarTools(server, client, new NodeAttachmentIO());
  registerExpenseTools(server, client, new NodeAttachmentIO());
  registerJournalTools(server, client);
  registerDecisionTools(server, client);
}
