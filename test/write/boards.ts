import assert from 'node:assert/strict';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { data } from '../support.js';
import type { TestFile } from './fixture.js';

type Call = (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
type Ids = Record<string, string>;

function compare(a: unknown, b: unknown, path = 'page') {
  if (typeof a === 'number' && typeof b === 'number') {
    assert(Math.abs(a - b) < .001, `${path} differs: ${a}, ${b}`);
  } else if (a && b && typeof a === 'object' && typeof b === 'object') {
    assert.equal(Array.isArray(a), Array.isArray(b), path);
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), path);
    for (const [key, value] of Object.entries(a)) compare(value, (b as Record<string, unknown>)[key], path + '.' + key);
  } else assert.equal(a, b, path);
}

async function saved(file: TestFile, ids: Ids) {
  const names = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
  const { objects } = await file.read();
  // Map generated keys and references, preserving array order and every shape field.
  return JSON.parse(JSON.stringify(objects).replace(/[0-9a-f-]{36}/g, id => names.get(id) ?? id));
}

export async function checkBoards(createFile: () => Promise<TestFile>, call: Call, starts: () => number) {
  const panel = { type: 'create_board', tempId: '$fixed', name: 'Fixed', color: '#f1efe8',
    x: 720, y: 90, width: 96, height: 580 };
  const child = { type: 'create_rectangle', tempId: '$first', parentId: '$fixed', name: 'Top',
    x: 708.5, y: 94, width: 58.25, height: 40, color: '#1144bb' };
  const operations = [panel, child, { ...child, tempId: '$second', x: 740, y: 116, color: '#cb4372' }];
  const routes = [];
  for (const mode of ['browserless', 'browser']) {
    const file = await createFile();
    const url = file.target.url;
    const start = starts();
    const apply = async (operations: unknown[]) => {
      const preview = data(await call('apply_changes', { url, mode: mode === 'browser' ? mode : 'auto', operations, dryRun: true }));
      assert.equal(preview.route, mode);
      const result = data(await call('apply_changes', { url, mode, operations, expectedSnapshotId: preview.snapshotId }));
      assert.equal(result.route, mode);
      assert.equal(result.saveState, 'confirmed');
      return result.tempIdToRealId as Ids;
    };
    const ids = await apply(operations);
    const initial = await saved(file, ids);
    Object.assign(ids, await apply([{ ...child, tempId: '$last', parentId: ids.$fixed, x: 790, y: 640 }]));
    if (mode === 'browserless') assert.equal(starts(), start);
    const appended = await saved(file, ids);
    assert.deepEqual(appended.$fixed.shapes, ['$first', '$second', '$last']);
    const { documentHandle } = data(await call('open_document', { url }));
    const render = async (shapeId: string) => {
      const result = await call('export_shape', { documentHandle, shapeId });
      const image = result.content.find(item => item.type === 'image');
      assert(image);
      return Buffer.from(image.data, 'base64');
    };
    const fixed = await render(ids.$fixed);
    assert.equal(fixed.readUInt32BE(16), 96);
    assert.equal(fixed.readUInt32BE(20), 581); // A 580px resize rounds up in Penpot 2.20.
    data(await call('close_document', { documentHandle }));
    assert.deepEqual(await saved(file, ids), appended);
    routes.push({ initial, appended, fixed });
  }
  const [direct, plugin] = routes;
  compare(direct.initial, plugin.initial);
  compare(direct.appended, plugin.appended);
  assert(direct.fixed.equals(plugin.fixed), 'Reopened fixed board PNG differs');
  console.log('PASS direct and plugin boards agree on saved geometry, paint order, clipping and reopened PNG');
}
