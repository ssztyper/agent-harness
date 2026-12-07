// A stdio MCP server for tools/context-audit.mjs checks: answers initialize and tools/list with N tools (argv[2]).
import { createInterface } from 'node:readline';
const n = Number(process.argv[2] || 3);
const tools = Array.from({ length: n }, (_, i) => ({ name: `tool_${i}`, description: `Does thing ${i} in a long and wordy way. `.repeat(8), inputSchema: { type: 'object', properties: { x: { type: 'string' } } } }));
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } }));
  if (m.method === 'tools/list') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools } }));
});
