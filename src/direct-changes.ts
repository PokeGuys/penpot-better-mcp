import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { IdMap, Patch, Plan, Shape, Snapshot } from './changes.js';

export const rootId = '00000000-0000-0000-0000-000000000000';
type Geometry = { x: number; y: number; width: number; height: number };

function independent(s: Shape) {
  return !s.blocked && !s.rotation && !s.flipX && !s.flipY && !s.componentId && !s.componentFile &&
    !s.componentRoot && !s.mainInstance && !s.shapeRef && !s.touched && !s.remoteSynced &&
    !s.variantId && !s.variantContainer && !s.maskedGroup && !s.appliedTokens && !s.layoutItemAbsolute;
}

// Preserve paint servers, library references and token bindings on the plugin path.
function singleColor(s: Shape) {
  if (!Array.isArray(s.fills) || s.fills.length !== 1) return false;
  const [fill] = s.fills;
  return typeof fill?.fillColor === 'string' && /^#[0-9a-f]{6}$/i.test(fill.fillColor) &&
    Object.keys(fill).every(k => k === 'fillColor' || k === 'fillOpacity');
}

// Validate each touched child list once. Only the root and its immediate boards
// can be parents here, so no unexamined ancestor can carry a component override.
export function directReason({ objects }: Snapshot, patches: Patch[]) {
  const root = objects[rootId];
  if (root.layout || !independent(root)) return;
  const members = new Map<string, Set<string>>();
  function contains(parent: Shape, id: string) {
    if (typeof parent.id !== 'string' || !Array.isArray(parent.shapes)) return false;
    let ids = members.get(parent.id);
    if (!ids) {
      ids = new Set(parent.shapes);
      if (ids.size !== parent.shapes.length) return false;
      members.set(parent.id, ids);
    }
    return ids.has(id);
  }
  function board(s: Shape) {
    return s.type === 'frame' && s.parentId === rootId && s.frameId === rootId &&
      typeof s.id === 'string' && contains(root, s.id) && independent(s) && Array.isArray(s.shapes) &&
      (!s.layout || s.layout === 'flex');
  }
  let reason = 'independent_rectangles';
  for (const p of patches) {
    if (p.create) {
      if (p.create.kind !== 'rect' || p.create.parentId) return;
      continue;
    }
    if (p.text !== undefined || p.rowGap !== undefined || p.columnGap !== undefined) return;
    const s = objects[p.id];
    if (!independent(s) || typeof s.parentId !== 'string' || s.frameId !== s.parentId ||
        (p.color && !singleColor(s))) return;
    if (s.type === 'frame') {
      if (!board(s)) return;
    } else if (s.type !== 'rect' && s.type !== 'circle' && s.type !== 'path' && s.type !== 'text') return;
    if (s.parentId === rootId) {
      if (s.constraintsH || s.constraintsV || !contains(root, p.id)) return;
    } else {
      const parent = objects[s.parentId];
      if (parent?.id !== s.parentId || !board(parent) || !contains(parent, p.id)) return;
    }
    if (s.type !== 'rect' || s.parentId !== rootId) reason = 'layer_properties';
  }
  return reason;
}

const matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const fills = (fillColor: string) => [{ fillColor, fillOpacity: 1 }];
export function rectangle(id: string, name: string, color: string, { x, y, width, height }: Geometry) {
  return {
    type: 'add-obj' as const, id, parentId: rootId, frameId: rootId,
    obj: {
      id, name, parentId: rootId, frameId: rootId, type: 'rect', x, y, width, height,
      rotation: 0, transform: matrix, transformInverse: matrix,
      points: [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }],
      selrect: { x, y, width, height, x1: x, y1: y, x2: x + width, y2: y + height },
      r1: 0, r2: 0, r3: 0, r4: 0, proportion: 1, proportionLock: false, fills: fills(color), strokes: [],
    },
  };
}

export type Change = ReturnType<typeof rectangle> | {
  type: 'mod-obj'; id: string; operations: { type: 'set'; attr: 'name' | 'fills'; val: unknown }[];
};

export function directChanges(plan: Plan) {
  if (plan.route !== 'browserless') throw new Error('Expected direct plan');
  const tempIdToRealId: IdMap = {};
  const changes = plan.patches.map<Change>(p => {
    if (p.create) {
      if (p.create.kind !== 'rect' || p.create.parentId) throw new Error('Expected an independent rectangle');
      const id = tempIdToRealId[p.id] = randomUUID();
      return rectangle(id, p.name!, p.color!, p.create);
    }
    const change: Change = { type: 'mod-obj', id: p.id, operations: [] };
    if (p.name !== undefined) change.operations.push({ type: 'set', attr: 'name', val: p.name });
    if (p.color) change.operations.push({ type: 'set', attr: 'fills', val: fills(p.color) });
    return change;
  });
  return { changes, tempIdToRealId };
}

// Only the requested fields can change. Include each affected parent once so
// reorderings, orphaned layers and incidental layout changes fail confirmation.
export function matchesDirectEdit(before: Snapshot, after: Snapshot, patches: Patch[], ids: IdMap) {
  const expected = new Map<string, Shape>();
  const root = before.objects[rootId];
  const added: string[] = [];
  expected.set(rootId, root);
  for (const p of patches) {
    if (p.create) {
      added.push(ids[p.id]);
      continue;
    }
    const old = before.objects[p.id];
    const parent = old.parentId as string;
    if (!expected.has(parent)) expected.set(parent, before.objects[parent]);
    expected.set(p.id, { ...old, ...(p.name !== undefined && { name: p.name }), ...(p.color && { fills: fills(p.color) }) });
  }
  if (added.length) expected.set(rootId, { ...root, shapes: [...(root.shapes as string[] ?? []), ...added] });
  for (const [id, shape] of expected) {
    if (!isDeepStrictEqual(shape, after.objects[id])) return false;
  }
  return true;
}
