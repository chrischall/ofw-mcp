import { join } from 'node:path';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

// The built npm bin and the .mcpb bundle both boot and serve tools/list over
// stdio with no credentials (the bundle from a dir with no node_modules).
// Skipped when dist/ is absent; CI's build step runs before the suite.
defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  minTools: 25,
  mustInclude: ['ofw_healthcheck', 'ofw_list_messages', 'ofw_list_events'],
  blankEnv: ['OFW_USERNAME', 'OFW_PASSWORD'],
  build: 'skip-if-missing',
});
