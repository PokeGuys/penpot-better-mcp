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
  const flex = (direction: 'row' | 'column', x: number) => {
    const tempId = '$' + direction;
    return [
      { ...panel, tempId, direction, x, y: 48, width: 260, height: 140 },
      ...[0, 1, 2].map(i => ({ ...child, tempId: tempId + i, parentId: tempId, x: i, y: 0,
        width: 48 + i, height: 22 + i, color: i === 1 ? '#cb4372' : '#1144bb' })),
    ];
  };
  const operations = [panel, child, { ...child, tempId: '$second', x: 740, y: 116, color: '#cb4372' },
    ...flex('row', 18), ...flex('column', 340), { type: 'set_flex_gap', id: '$row', columnGap: 8 }];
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
    for (const key of ['$row', '$column'])
      assert.deepEqual(appended[key].shapes, [key + 2, key + 1, key + 0]);
    const gaps = [{ type: 'set_flex_gap', id: ids.$row, columnGap: 11 },
      { type: 'set_flex_gap', id: ids.$column, rowGap: 9 }];
    const preview = data(await call('apply_changes', { url, operations: gaps, dryRun: true }));
    assert.equal(preview.reason, 'design_dependencies');
    let { documentHandle } = data(await call('open_document', { url }));
    const render = async (shapeId: string) => {
      const result = await call('export_shape', { documentHandle, shapeId });
      const image = result.content.find(item => item.type === 'image');
      assert(image);
      return Buffer.from(image.data, 'base64');
    };
    const fixed = await render(ids.$fixed);
    assert.equal(fixed.readUInt32BE(16), 96);
    assert.equal(fixed.readUInt32BE(20), 581); // A 580px resize rounds up in Penpot 2.20.
    const images = [fixed, await render(ids.$row), await render(ids.$column)];
    const order = data(await call('execute_code', { documentHandle, code:
      'return penpot.root.children.map(b => b.children.map(item => item.id))' })).result;
    assert.deepEqual(order, [appended.$fixed.shapes.map((key: string) => ids[key]),
      ...['$row', '$column'].map(key => [0, 1, 2].map(i => ids[key + i]))]);
    assert.deepEqual(await saved(file, ids), appended);
    const reflow = data(await call('apply_changes', { url, operations: gaps, expectedSnapshotId: preview.snapshotId }));
    assert.equal(reflow.route, 'browser');
    data(await call('close_document', { documentHandle }));
    const edited = await saved(file, ids);
    assert(Math.abs(edited.$row1.x - edited.$row0.x - edited.$row0.width - 11) < .001);
    assert(Math.abs(edited.$column1.y - edited.$column0.y - edited.$column0.height - 9) < .001);
    documentHandle = data(await call('open_document', { url })).documentHandle;
    images.push(await render(ids.$row), await render(ids.$column));
    data(await call('close_document', { documentHandle }));
    assert.deepEqual(await saved(file, ids), edited);
    routes.push({ initial, appended, edited, images });
  }
  const [direct, plugin] = routes;
  compare(direct.initial, plugin.initial);
  compare(direct.appended, plugin.appended);
  compare(direct.edited, plugin.edited);
  direct.images.forEach((png, i) => assert(png.equals(plugin.images[i]), 'Reopened PNG differs at ' + i));
  console.log('PASS direct and plugin boards agree on geometry, order, clipping, native Flex reflow and reopened PNGs');
}
