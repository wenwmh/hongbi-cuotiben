import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { id, page, z } from '@hongbi/schema';
import { LocalFsStorageAdapter, PyToolsClient, pageKey } from '@hongbi/grading-core';
import { createGradingMcp } from './index.js';
const scope = z
  .object({ submissionId: id, pageCount: page, storageRoot: z.string().min(1), pyUrl: z.url() })
  .parse(JSON.parse(process.env.HONGBI_TASK_SCOPE ?? 'null'));
const storage = new LocalFsStorageAdapter(scope.storageRoot);
const server = createGradingMcp({
  py: new PyToolsClient(scope.pyUrl),
  readPage: async (n, signal) => {
    if (n > scope.pageCount) throw new Error('Unknown page');
    return storage.get(pageKey('submission', scope.submissionId, n, 'full'), 12_000_000, signal);
  },
});
await server.connect(new StdioServerTransport());
