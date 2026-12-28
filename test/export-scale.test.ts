import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ExportOptions } from '../src/adapter.js';
import { loadConfig } from '../src/config.js';
import type { GatewayApi } from '../src/gateway.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { createMcpServer } from '../src/server.js';

const target = { fileId: 'file', pageId: 'page', url: 'https://penpot.example' };
const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

function adapterReplying(reply: unknown) {
  const adapter = new HeadlessAdapter(loadConfig({ PENPOT_MCP_ROUTING: 'explicit' }));
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  adapter['activate'] = async () => undefined;
  adapter['call'] = async (name: string, args: Record<string, unknown>) => { calls.push({ name, args }); return text(reply); };
  return { adapter, calls };
}

test('scale 1 keeps the official export call and larger scales render the same shape as a PNG', async () => {
  const { adapter, calls } = adapterReplying({ result: { __type: 'base64', data: 'iVBORw==' }, log: '' });
  await adapter.exportShape(target, { shapeId: 'a', format: 'png', scale: 1 });
  assert.deepEqual(calls.pop(), { name: 'export_shape', args: { shapeId: 'a', format: 'png', mode: 'shape' } });
  const image = await adapter.exportShape(target, { shapeId: 'a"b', format: 'png', scale: 2 });
  assert.deepEqual(image.content, [{ type: 'image', data: 'iVBORw==', mimeType: 'image/png' }]);
  const { name, args } = calls.pop()!;
  assert.equal(name, 'execute_code');
  assert.match(String(args.code), /findShapeById\("a\\"b"\)/);
  assert.match(String(args.code), /type: 'png', scale: 2/);
});

test('a scaled export without image data fails instead of returning text', async () => {
  const { adapter } = adapterReplying({ result: null, log: '' });
  await assert.rejects(adapter.exportShape(target, { shapeId: 'page', format: 'png', scale: 2 }), { code: 'INVALID_EXPORT' });
});

test('export_shape accepts scale 1 to 4 for rendered PNGs only', async () => {
  const seen: ExportOptions[] = [];
  const gateway = { export: async (_: string, args: ExportOptions) => { seen.push(args); return { content: [] }; } } as unknown as GatewayApi;
  const server = createMcpServer(gateway), client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const call = (args: object) => client.callTool({ name: 'export_shape', arguments: { documentHandle: randomUUID(), shapeId: randomUUID(), ...args } });
    for (const args of [{ scale: 0 }, { scale: 5 }, { scale: 1.5 }, { scale: 2, format: 'svg' }, { scale: 2, mode: 'fill' }])
      assert((await call(args)).isError, JSON.stringify(args));
    assert.equal(seen.length, 0);
    assert(!(await call({})).isError);
    assert(!(await call({ scale: 4 })).isError);
    assert.deepEqual(seen.map(s => s.scale), [1, 4]);
  } finally { await client.close(); await server.close(); }
});
