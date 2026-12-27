import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { authenticate } from '../src/access.js';
import { BackendReader } from '../src/backend-reader.js';
import { Diagnostics } from '../src/diagnostics.js';
import { Gateway } from '../src/gateway.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { createHttpApp } from '../src/http.js';
import { RecoveryJournal } from '../src/recovery.js';
import { body, data, writeReport } from './support.js';
import { isolatedTeam } from './write/fixture.js';
import { checkBoards } from './write/boards.js';

const team = await isolatedTeam();
const recoveryDir = await mkdtemp(join(tmpdir(), 'penpot-batch-recovery-'));
const events: Record<string, unknown>[] = [];
const diagnostics = new Diagnostics(e => events.push(e));
const gateway = new Gateway(() => new HeadlessAdapter(team.config, diagnostics), team.config.baseUrl,
  600000, diagnostics, 2, new BackendReader(team.config, diagnostics),
  new RecoveryJournal(team.config.baseUrl, recoveryDir));
const accounts = Array.from({ length: 9 }, (_, i) => ({
  name: 'agent' + i, role: i === 8 ? 'read' as const : 'edit' as const, token: randomUUID(),
}));
const clients = accounts.map(a => new Client({ name: a.name, version: '1' }));
const server = createHttpApp(gateway, async h => authenticate(h, accounts)).listen(0, '127.0.0.1');
const call = async (i: number, name: string, args: Record<string, unknown>) =>
  CallToolResultSchema.parse(await clients[i].callTool({ name, arguments: args }, CallToolResultSchema, { timeout: 180000 }));
const starts = () => events.filter(e => e.event === 'browser_started').length;
const metrics: Record<string, number> = {};

try {
  await once(server, 'listening');
  const endpoint = new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp');
  await Promise.all(clients.map((c, i) => c.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer ' + accounts[i].token } },
  }))));
  const destination = { teamId: team.teamId, projectId: team.projectId, name: '第一份設計' };
  assert((await call(8, 'create_file', destination)).isError);
  const previewFile = () => call(0, 'create_file', { ...destination, dryRun: true }).then(data);
  assert.equal((await previewFile()).sameNameCount, 0);
  const blank = data(await call(0, 'create_file', destination));
  const savedBlank = data(await call(8, 'read_document', { url: blank.url }));
  assert.equal(savedBlank.file.id, blank.fileId);
  assert.equal(savedBlank.file.name, destination.name);
  assert.equal(savedBlank.pages[0].id, blank.pageId);
  assert.equal((await previewFile()).sameNameCount, 1);
  assert.equal(starts(), 0);
  console.log('PASS create_file from an empty project, verified URL and role enforcement without Chromium');

  const file = await team.createFile();
  const url = file.target.url;
  const apply = (i: number, operations: unknown[], options = {}) => call(i, 'apply_changes', { url, operations, ...options });
  const editTools = (await clients[0].listTools()).tools;
  assert(editTools.some(t => t.name === 'apply_changes' && t.inputSchema.properties?.operations));
  assert(!(await clients[8].listTools()).tools.some(t => t.name === 'apply_changes'));
  const create = { type: 'create_rectangle', tempId: '$box', x: 8, y: 12, width: 88, height: 48, color: '#334455', name: 'Box' };
  assert((await apply(8, [create])).isError);
  const initial = data(await call(0, 'read_document', { url }));
  const ops = [create, { type: 'rename', id: '$box', name: 'Primary Button' },
    { type: 'set_fill', id: '$box', color: '#2563EB' }];
  const preview = data(await apply(0, ops, { dryRun: true }));
  assert.equal(preview.route, 'browserless');
  assert.equal(preview.snapshotId, initial.snapshotId);
  assert((await apply(1, [create, { type: 'rename', id: randomUUID(), name: 'missing' }])).isError);
  assert.equal((await file.read()).revn, initial.file.revision);
  const created = data(await apply(0, ops, { expectedSnapshotId: preview.snapshotId }));
  const id = created.tempIdToRealId.$box;
  assert.deepEqual(created.shapeIds, [id]);
  assert.equal(created.operationCount, 3);
  assert.equal(created.saveState, 'confirmed');
  assert.equal(created.route, 'browserless');
  const current = await file.read();
  assert.equal(current.objects[id].name, 'Primary Button');
  assert.equal(current.objects[id].fills?.[0].fillColor, '#2563eb');
  console.log('PASS write scope, dry run, all-target preflight and temporary IDs');

  const competing = await Promise.all([0, 1].map(i => apply(i, [
    { type: 'rename', id, name: 'Winner ' + i },
  ], { expectedSnapshotId: created.snapshotId })));
  assert.equal(competing.filter(r => r.isError).length, 1);
  assert.equal(body(competing.find(r => r.isError)!).code, 'WRITE_CONFLICT');

  const start = performance.now();
  const batches = await Promise.all(accounts.slice(0, 8).map((_, i) => apply(i, [
    { ...create, name: 'Box ' + i, y: 100 + i * 50 },
  ], { queueId: randomUUID() }).then(data)));
  metrics.eightClientsMs = Math.round(performance.now() - start);
  const saved = await file.read();
  assert.equal(saved.revn, current.revn + 9);
  batches.forEach((r, i) => assert.equal(saved.objects[r.tempIdToRealId.$box].name, 'Box ' + i));
  const bulkStart = performance.now();
  const bulk = data(await apply(0, Array.from({ length: 1000 }, (_, i) =>
    ({ ...create, tempId: '$item' + i, x: (i % 40) * 100, y: 800 + Math.floor(i / 40) * 60 }))));
  metrics.thousandBoxesMs = Math.round(performance.now() - bulkStart);
  assert.equal(bulk.shapeIds.length, 1000);
  const [first, second] = bulk.shapeIds;
  const edited = data(await apply(1, [
    { type: 'rename', id: first, name: 'Primary Button' },
    { type: 'set_fill', id: second, color: '#2563EB' },
  ], { expectedSnapshotId: bulk.snapshotId }));
  assert.equal(edited.route, 'browserless');
  assert.equal(edited.revision, bulk.revision + 1);
  const updated = (await file.read()).objects;
  assert.equal(updated[first].name, 'Primary Button');
  assert.equal(updated[first].fills?.[0].fillColor, '#334455');
  assert.equal(updated[second].name, 'Box');
  assert.equal(updated[second].fills?.[0].fillColor, '#2563eb');
  assert.equal(starts(), 0);
  assert(events.filter(e => e.operation === 'apply_changes').every(e => e.upstreamCalls === 0));
  console.log('PASS eight clients, stale plan refusal, 1,000 creations and a two-target edit without Chromium', metrics);

  const design = await team.createFile();
  const link = design.target.url;
  const batch = (operations: unknown[], options = {}) => call(0, 'apply_changes', { url: link, operations, ...options });
  const forced = data(await batch(ops, { mode: 'browser' }));
  assert.equal(forced.route, 'browser');
  const { documentHandle } = data(await call(0, 'open_document', { url: link }));
  const execute = async (code: string) => data(await call(0, 'execute_code', { documentHandle, code })).result;
  const parts = await execute(`
    const row=penpot.createBoard();row.resize(420,140);row.y=180;
    for(let i=0;i<2;i++){const r=penpot.createRectangle();r.resize(50,40);row.appendChild(r);}
    const flex=row.addFlexLayout();flex.dir='row';flex.columnGap=10;
    const label=penpot.createText('Design');label.fontSize='18';label.y=80;
    const swatch=penpot.createRectangle();swatch.y=400;
    const component=penpot.library.local.createComponent([swatch]);
    const icon=penpot.createRectangle();icon.y=500;
    const other=penpot.library.local.createComponent([icon]);
    const copy=component.instance();copy.x=240;copy.y=400;
    return {board:row.id,text:label.id,source:component.mainInstance().id,other:other.mainInstance().id,
      main:component.mainInstance().children[0].id,copy:copy.children[0].id};
  `);
  // Use an official render as a disposable PNG. Compare the live plugin's original
  // fill with the saved URL path, independently of rendered shape dimensions.
  const render = await call(0, 'export_shape', { documentHandle, shapeId: forced.shapeIds[0] });
  const image = render.content.find(item => item.type === 'image');
  assert(image);
  const bytes = Buffer.from(image.data, 'base64');
  const shapeId = await execute(`
    const media=await penpot.uploadMediaData('fixture',new Uint8Array([${bytes.join(',')}]),'image/png');
    const s=penpot.createRectangle();s.x=800;s.y=450;s.resize(128,128);
    s.fills=[{fillImage:media,fillOpacity:1}];return s.id;
  `);
  const live = await call(0, 'export_shape', { documentHandle, shapeId, mode: 'fill' });
  assert.equal(live.content.find(item => item.type === 'image')?.data, image.data);
  const simple = [{ type: 'rename', id: forced.shapeIds[0], name: 'Live' }];
  assert.equal(data(await call(1, 'apply_changes', { url: link, operations: simple, dryRun: true })).reason, 'active_editor');
  assert.equal(body(await batch(simple, { mode: 'browserless' })).code, 'BROWSER_REQUIRED');
  data(await call(0, 'close_document', { documentHandle }));
  const beforeFill = starts();
  const { snapshotId, pages } = data(await call(0, 'read_document', { url: link }));
  const fill = { url: link, shapeId, pageId: pages[0].id, snapshotId, mode: 'fill' };
  const original = await call(1, 'export_shape', fill);
  assert.equal(original._meta?.snapshotId, snapshotId);
  assert.deepEqual(original.content, live.content.filter(item => item.type === 'image'));
  assert((await call(8, 'export_shape', fill)).isError);
  for (const invalid of [{ documentHandle }, { mode: 'shape' }, { shapeId: 'page' }, { format: 'svg' }, { mediaId: randomUUID() }])
    assert((await call(0, 'export_shape', { ...fill, ...invalid })).isError);
  assert.equal(body(await call(0, 'export_shape', { ...fill, url: link + '&page-id=' + randomUUID() })).code, 'INVALID_PAGE');
  assert.equal(starts(), beforeFill);
  console.log('PASS URL fill matches original PNG bytes, with no editor and no read-role export');

  const mixed = [
    ...simple, { type: 'set_text', id: parts.text, text: 'Updated Typography', fontSize: 26 },
    { type: 'set_flex_gap', id: parts.board, columnGap: 26 },
    { type: 'set_fill', id: parts.main, color: '#cd5041' },
  ];
  const check = data(await batch(mixed, { dryRun: true }));
  assert.equal(check.reason, 'design_dependencies');
  const initialWidth = (await design.read()).objects[parts.text].width;
  const applied = data(await batch(mixed, { expectedSnapshotId: check.snapshotId }));
  assert.equal(applied.route, 'browser');
  assert.equal(body(await call(0, 'export_shape', fill)).code, 'SNAPSHOT_CHANGED');
  const { objects } = await design.read();
  const children = objects[parts.board].shapes!.map(key => objects[key]).sort((a,b) => a.x - b.x);
  assert.equal(Math.round(children[1].x - children[0].x - children[0].width), 26);
  assert.equal(objects[parts.copy].fills?.[0].fillColor, '#cd5041');
  assert(objects[parts.text].width > initialWidth);
  const positions = objects[parts.text].positionData as { text: string; fontSize: string }[];
  assert.equal(positions.map(p => p.text).join(''), 'Updated Typography');
  assert(positions.every(p => p.fontSize === '26px'));
  assert.equal(objects[forced.shapeIds[0]].name, 'Live');
  const nested = [
    { type: 'create_board', tempId: '$row', name: 'New row', x: 0, y: 700, width: 700, height: 160,
      direction: 'row', color: '#ffffff' },
    { type: 'set_flex_gap', id: '$row', columnGap: 16 },
    { ...create, tempId: '$icon', parentId: '$row' },
    { type: 'create_text', tempId: '$label', parentId: '$row', name: 'Label', x: 0, y: 0,
      text: 'Hello', fontSize: 20 },
    { type: 'set_text', id: '$label', text: 'Continue', fontSize: 24 },
    { type: 'create_instance', tempId: '$copy', parentId: '$row', name: 'Linked swatch',
      mainId: parts.source, x: 0, y: 0 },
    { type: 'create_board', tempId: '$col', name: 'New column', x: 730, y: 700, width: 220, height: 320,
      direction: 'column', color: '#ffffff' },
    { type: 'set_flex_gap', id: '$col', rowGap: 12 },
    { ...create, tempId: '$top', parentId: '$col' },
    { ...create, tempId: '$bottom', parentId: '$col' },
    { type: 'create_instance', tempId: '$other', name: 'Other', mainId: parts.other, x: 300, y: 900 },
    { type: 'create_instance', tempId: '$again', name: 'Second swatch', mainId: parts.source, x: 400, y: 900 },
    { type: 'create_text', tempId: '$title', name: 'Title', x: 100, y: 620, text: 'Actions', fontSize: 28 },
  ];
  const result = await batch(nested, { expectedSnapshotId: applied.snapshotId });
  const { tempIdToRealId: ids } = data(result);
  const row = (await design.read()).objects;
  assert.equal(row[ids.$row].shapes?.length, 3);
  assert.equal(row[ids.$copy].shapeRef, parts.source);
  assert.equal(row[ids.$other].shapeRef, parts.other);
  assert.equal(row[ids.$again].shapeRef, parts.source);
  assert.equal(row[ids.$copy].name, 'Linked swatch');
  const columnGap = Math.round(row[ids.$label].x - row[ids.$icon].x - row[ids.$icon].width);
  const rowGap = Math.round(row[ids.$bottom].y - row[ids.$top].y - row[ids.$top].height);
  assert.equal(columnGap, 16);
  assert.equal(Math.round(row[ids.$copy].x - row[ids.$label].x - row[ids.$label].width), 16);
  assert.equal(rowGap, 12);
  assert.equal(row[ids.$title].y, 620);

  const properties = [
    { type: 'rename', id: ids.$title, name: 'Heading' },
    { type: 'set_fill', id: ids.$col, color: '#ffeedd' },
    { type: 'set_fill', id: ids.$bottom, color: '#cc4422' },
  ];
  const reopened = data(await call(0, 'open_document', { url: link }));
  assert.equal(data(await call(1, 'apply_changes', { url: link, operations: properties, dryRun: true })).reason, 'active_editor');
  data(await call(0, 'close_document', { documentHandle: reopened.documentHandle }));
  const previous = starts();
  for (const id of [parts.main, parts.copy, parts.source, ids.$copy]) {
    assert.equal(data(await batch([...properties, { type: 'rename', id, name: 'Test' }],
      { dryRun: true })).route, 'browser');
  }
  const ready = data(await batch(properties, { dryRun: true }));
  assert.equal(ready.reason, 'layer_properties');
  const updatedProperties = data(await batch(properties, { mode: 'browserless', expectedSnapshotId: ready.snapshotId }));
  assert.equal(updatedProperties.route, 'browserless');
  const expected = structuredClone(row);
  expected[ids.$title].name = 'Heading';
  expected[ids.$col].fills = [{ fillColor: '#ffeedd', fillOpacity: 1 }];
  expected[ids.$bottom].fills = [{ fillColor: '#cc4422', fillOpacity: 1 }];
  assert.deepEqual((await design.read()).objects, expected);
  assert.equal(starts(), previous);
  await checkBoards(team.createFile, (name, args) => call(0, name, args), starts);
  const traces = events.filter(e => e.operation === 'apply_changes');
  for (const reason of ['independent_rectangles', 'layer_properties', 'fixed_boards', 'new_flex_boards'])
    assert(traces.some(e => e.route === 'browserless' && e.reason === reason && e.verified === true));
  assert(traces.some(e => e.route === 'browser' && e.reason === 'active_editor' && e.dryRun && !('verified' in e)));
  assert(!JSON.stringify(traces).includes(ids.$row));
  assert.equal((await gateway.pendingReviews()).count, 0);
  assert.deepEqual(await readdir(recoveryDir), []);
  console.log('PASS forced browser, live editor guard, mixed layout, typography and instance synchronization');
  await writeReport('apply-changes.json', {
    at: new Date().toISOString(), status: 'passed', transport: 'HTTP MCP', recovery: 'disk',
    metrics, samples: 1,
    browserless: { clients: batches.length, created: bulk.shapeIds.length, edited: edited.shapeIds.length,
      revisionDelta: edited.revision - bulk.revision, conflicts: competing.filter(r => r.isError).length },
    browser: { columnGap, rowGap, fontSize: positions[0].fontSize, linkedInstance: row[ids.$copy].shapeRef === parts.source },
  });
} finally {
  await Promise.allSettled(clients.map(c => c.close()));
  server.close();
  try { await gateway.shutdown(); } finally {
    try { await team.cleanup(); } finally { await rm(recoveryDir, { recursive: true, force: true }); }
  }
}
