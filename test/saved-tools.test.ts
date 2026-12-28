import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BackendReader } from '../src/backend-reader.js';
import { parseDocument } from '../src/document.js';
import type { GatewayApi } from '../src/gateway.js';
import { imageImportScript } from '../src/image-file.js';
import { exportedAssetId, unzip } from '../src/saved-export.js';
import { createMcpServer } from '../src/server.js';

const site = 'https://penpot.example';
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [teamId, fileId, pageA, pageB, profileId] = [1, 2, 3, 4, 5].map(id);
const link = `${site}/#/workspace?team-id=${teamId}&file-id=${fileId}`;
const png = (n: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([n])]);

function zip(entries: [string, Buffer][]) {
  const locals: Buffer[] = [], central: Buffer[] = []; let offset = 0;
  for (const [name, data] of entries) {
    const packed = deflateRawSync(data), title = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(8, 8); local.writeUInt16LE(title.length, 26);
    const head = Buffer.alloc(46); head.writeUInt32LE(0x02014b50); head.writeUInt16LE(8, 10); head.writeUInt32LE(packed.length, 20);
    head.writeUInt16LE(title.length, 28); head.writeUInt32LE(offset, 42);
    locals.push(local, title, packed); central.push(head, title); offset += 30 + title.length + packed.length;
  }
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

const shape = (n: number, extra = {}) => [id(n), { id: id(n), name: 'Shape ' + n, type: 'frame', ...extra }];
const file = {
  id: fileId, name: 'Kit', revn: 1, vern: 0, teamId, projectId: id(9), isShared: true,
  data: { pages: [pageA, pageB], pagesIndex: {
    [pageA]: { id: pageA, name: 'A', objects: Object.fromEntries([shape(10, { width: 48, height: 48.004 }), shape(11)]) },
    [pageB]: { id: pageB, name: 'B', objects: Object.fromEntries([shape(12)]) } },
  components: {
    a: { id: id(20), name: 'SQL Database', path: 'Icon / Data', mainInstanceId: id(10), mainInstancePage: pageA },
    b: { id: id(21), name: 'Cloud', path: 'Icon / Cloud' }, c: { id: id(22), name: 'Old', path: 'Icon', deleted: true } },
  colors: { d: { id: id(23), name: 'Data Blue', path: '', color: '#2563eb' } } },
};

async function reader(t: { after(fn: () => unknown): void }, exporter: (body: string, count: number) => Response | Promise<Response>, assets: Buffer[]) {
  const dir = await mkdtemp(join(tmpdir(), 'penpot-saved-')); t.after(() => rm(dir, { recursive: true }));
  const storageState = join(dir, 'session.json');
  await writeFile(storageState, JSON.stringify({ cookies: [{ name: 'auth-token', value: 'synthetic', domain: 'penpot.example', path: '/', secure: true, expires: -1 }] }), { mode: 0o600 });
  const seen: string[] = []; let exports = 0, active = 0, peak = 0;
  const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  const fetcher = (async (input: URL, init: RequestInit) => {
    const url = String(input); seen.push(url);
    assert.equal(init.redirect, 'error');
    if (url.endsWith('/get-file')) return reply(file);
    if (url.endsWith('/get-profile')) return reply({ id: profileId, email: 'synthetic' });
    if (url.endsWith('/get-team-shared-files')) return reply([{ id: fileId, name: 'Kit', teamId, projectId: id(9) }]);
    if (url.endsWith('/api/export')) {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return exporter(String(init.body), ++exports);
    }
    return new Response(new Uint8Array(assets[Number(url.slice(-2)) - 50]));
  }) as unknown as typeof fetch;
  return { reader: new BackendReader({ baseUrl: site, storageState, timeoutMs: 1000 }, undefined, fetcher), seen, peak: () => peak };
}
const asset = (n: number, host = site) => new Response(JSON.stringify({ '~:uri': { '~#uri': `${host}/assets/by-id/${id(50 + n)}` } }));
const options = { format: 'png' as const, scale: 2, draft: false };

test('saved exports send one page per request, one request at a time, and keep the requested order', async t => {
  const bodies: string[] = [];
  const f = await reader(t, (body, n) => { bodies.push(body); return asset((n - 1) % 2, 'https://elsewhere.example'); },
    [zip([[id(11) + '.png', png(11)], [id(10) + '.png', png(10)]]), png(12)]);
  const target = parseDocument(link, site);
  const run = () => f.reader.renderSaved(target, { ...options, shapeIds: [id(10), id(12), id(11), id(10)] });
  const [result] = await Promise.all([run(), run()]);
  assert.equal(f.peak(), 1);
  assert.equal(bodies.length, 4);
  assert(bodies[0].includes('~u' + id(10)) && bodies[0].includes('~u' + id(11)) && !bodies[0].includes('~u' + id(12)));
  assert(bodies[0].includes('"~:scale",2') && bodies[0].includes('"~:is-wasm",false'));
  assert(f.seen.every(url => url.startsWith(site + '/')), 'the login cookie only goes to the configured site');
  const [first, ...images] = result.content;
  assert.deepEqual(JSON.parse((first as { text: string }).text).exports.map((s: { id: string }) => s.id), [id(10), id(12), id(11)]);
  assert.deepEqual(images.map(image => Buffer.from((image as { data: string }).data, 'base64').at(-1)), [10, 12, 11]);
});

test('saved exports report missing shapes, a busy exporter and wrong content, then keep working', async t => {
  const f = await reader(t, (_, n) => n === 1 ? new Response('{}', { status: 500 }) : asset(n === 2 ? 0 : 1), [Buffer.from('<html>'), png(1)]);
  const target = parseDocument(link, site), run = (n: number) => f.reader.renderSaved(target, { ...options, shapeIds: [id(n)] });
  await assert.rejects(run(99), { code: 'OBJECT_NOT_FOUND' });
  await assert.rejects(f.reader.renderSaved(parseDocument(link + '&page-id=' + pageB, site), { ...options, shapeIds: [id(10)] }), { code: 'OBJECT_NOT_FOUND' });
  await assert.rejects(run(10), { code: 'EXPORT_FAILED' });
  await assert.rejects(run(10), { code: 'EXPORT_FAILED' });
  assert.equal((await run(10)).content[1].type, 'image');
});

test('the exporter reply and its ZIP are checked', () => {
  for (const bad of ['', 'null', '{}', JSON.stringify({ '~:uri': { '~#uri': site + '/assets/by-id/../rpc' } })])
    assert.throws(() => exportedAssetId(Buffer.from(bad)), { code: 'EXPORT_FAILED' });
  assert.deepEqual([...unzip(zip([['a', Buffer.from('one')], ['b', Buffer.from('two')]]))].map(([k, v]) => k + v), ['aone', 'btwo']);
  assert.throws(() => unzip(zip([['a', Buffer.alloc(2000)]]), 1000), { code: 'EXPORT_FAILED' });
  assert.throws(() => unzip(Buffer.from('not a zip')), { code: 'EXPORT_FAILED' });
});

test('library search matches every word in path and name, and a miss lists the groups', async t => {
  const f = await reader(t, () => asset(0), []);
  const search = async (query?: string) => JSON.parse(((await f.reader.searchLibraries({ teamId, query })).content[0] as { text: string }).text);
  const found = await search('data icon');
  assert.deepEqual(found.items, [{ kind: 'component', id: id(20), name: 'SQL Database', path: 'Icon / Data', libraryId: fileId, width: 48, height: 48 }]);
  assert.equal(found.libraries[0].components, 2);
  assert.deepEqual((await search()).items.map((item: { name: string }) => item.name), ['Data Blue', 'Cloud', 'SQL Database']);
  const miss = await search('rocket');
  assert.equal(miss.total, 0);
  assert.deepEqual(miss.paths, ['', 'Icon / Cloud', 'Icon / Data']);
});

test('image import accepts real images inside allowed directories only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'penpot-image-')), outside = await mkdtemp(join(tmpdir(), 'penpot-outside-'));
  t.after(() => Promise.all([rm(root, { recursive: true }), rm(outside, { recursive: true })]));
  await writeFile(join(root, 'ok.png'), png(1));
  await writeFile(join(root, 'secret.png'), 'PRIVATE KEY');
  await writeFile(join(root, 'page.svg'), '<html><svg></svg></html>');
  await writeFile(join(root, 'big.png'), Buffer.concat([png(1), Buffer.alloc(5 * 1024 * 1024)]));
  await writeFile(join(outside, 'other.png'), png(2)); await symlink(join(outside, 'other.png'), join(root, 'link.png'));
  for (const name of ['secret.png', 'page.svg', 'link.png', 'missing.png', '../x.png', 'ok.txt'])
    await assert.rejects(imageImportScript(join(root, name), [root], {}), { code: 'IMAGE_NOT_ALLOWED' }, name);
  await assert.rejects(imageImportScript(join(outside, 'other.png'), [root], {}), { code: 'IMAGE_NOT_ALLOWED' });
  await assert.rejects(imageImportScript(join(root, 'big.png'), [root], {}), { code: 'IMAGE_TOO_LARGE' });

  const run = (code: string, scope: object) => new Function(...Object.keys(scope), `return (async () => {${code}\n})()`)(...Object.values(scope));
  const calls: unknown[] = [], parent = { appendChild: (child: unknown) => calls.push(child) };
  const rect = { id: 'r', name: '', type: 'rectangle', x: 0, y: 0, width: 5, height: 5 };
  const penpotUtils = { findShapeById: (key: string) => key === 'p' ? parent : null,
    importImage: async (...args: unknown[]) => { calls.push(args); return rect; } };
  const placed = await run(await imageImportScript(join(root, 'ok.png'), [root], { x: 7, width: 40, parentId: 'p' }), { penpotUtils, penpot: {} });
  assert.deepEqual(calls[0], [png(1).toString('base64'), 'image/png', 'ok.png', undefined, undefined, 40, undefined]);
  assert.equal(calls[1], rect); assert.equal(placed.x, 7); assert.equal(placed.shapeId, 'r');
  await assert.rejects(run(await imageImportScript(join(root, 'ok.png'), [root], { parentId: 'gone' }), { penpotUtils, penpot: {} }), /Nothing was imported/);
  assert.equal(calls.length, 2);

  await writeFile(join(root, 'logo.svg'), '<?xml version="1.0"?>\n<!-- a -->\n<svg viewBox="0 0 2 1">\u2028"`${x}</svg>');
  const vector = { ...rect, width: 20, height: 10, resize(w: number, h: number) { this.width = w; this.height = h; } }; let source = '';
  const svg = await run(await imageImportScript(join(root, 'logo.svg'), [root], { height: 50, name: 'Logo' }),
    { penpotUtils, penpot: { createShapeFromSvgWithImages: async (s: string) => { source = s; return vector; } } });
  assert(source.includes('\u2028"`${x}')); assert.deepEqual([svg.width, svg.height, svg.name], [100, 50, 'Logo']);
});

test('export_shape routes a url to the saved renderer and refuses mixed targets', async () => {
  const seen: unknown[][] = [];
  const gateway = { export: async (...args: unknown[]) => { seen.push(['live', ...args]); return { content: [] }; },
    exportSaved: async (...args: unknown[]) => { seen.push(['saved', ...args]); return { content: [] }; } } as unknown as GatewayApi;
  const server = createMcpServer(gateway, undefined, undefined, false, ['/allowed']), client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const call = (args: object) => client.callTool({ name: 'export_shape', arguments: args as Record<string, unknown> });
    const documentHandle = id(1);
    for (const args of [{ url: link, shapeId: 'page' }, { url: link, documentHandle, shapeId: id(1) }, { url: link, shapeId: [] }, { url: link, shapeId: [id(1)], mode: 'fill' },
      { url: link, shapeId: id(1), format: 'pdf', scale: 2 }, { documentHandle, shapeId: [id(1)] }, { documentHandle, shapeId: id(1), format: 'pdf' }, { documentHandle, shapeId: id(1), draft: true }])
      assert((await call(args)).isError, JSON.stringify(args));
    assert.equal(seen.length, 0);
    assert(!(await call({ url: link, shapeId: id(1), scale: 2 })).isError);
    assert(!(await call({ url: link, shapeId: [id(1), id(2)], format: 'pdf', draft: true, pageId: pageA })).isError);
    assert.deepEqual(seen, [['saved', link, { shapeIds: [id(1)], format: 'png', scale: 2, draft: false }, null, null].map(v => v ?? undefined),
      ['saved', link, { shapeIds: [id(1), id(2)], format: 'pdf', scale: 1, draft: true }, pageA, undefined]]);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    assert(names.includes('import_image'));
  } finally { await client.close(); await server.close(); }
});
