import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { flexFields, flexLine, inFlexRange, resize, type Box, type Geometry } from './board-layout.js';
import type { IdMap, Patch, Plan, Shape, Snapshot } from './changes.js';

export const rootId = '00000000-0000-0000-0000-000000000000';

export interface DirectPlan {
  route: 'browserless';
  reason: 'independent_rectangles' | 'layer_properties' | 'fixed_boards' | 'new_flex_boards';
  patches: Patch[];
  boxes: Map<string, Box>;
  flex: Set<string>;
}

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
export function planDirect({ objects }: Snapshot, patches: Patch[]): DirectPlan | undefined {
  const root = objects[rootId];
  if (root.layout || !independent(root)) return;
  const members = new Map<string, Set<string>>();
  function children(parent: Shape) {
    if (typeof parent.id !== 'string' || !Array.isArray(parent.shapes)) return;
    let ids = members.get(parent.id);
    if (!ids) {
      ids = new Set(parent.shapes);
      if (ids.size !== parent.shapes.length) return;
      members.set(parent.id, ids);
    }
    return ids;
  }
  function board(s: Shape) {
    return s.type === 'frame' && s.parentId === rootId && s.frameId === rootId &&
      typeof s.id === 'string' && children(root)?.has(s.id) && independent(s) && Array.isArray(s.shapes) &&
      (!s.layout || s.layout === 'flex');
  }
  const withBoards = patches.some(({ create: c }) => c?.kind === 'frame' || c?.parentId);
  if (withBoards && root.shapes !== undefined && !children(root)) return;
  const lines = new Map<string, ReturnType<typeof flexLine>>();
  const boards = new Set<string>();
  const boxes = new Map<string, Box>();
  let reason: DirectPlan['reason'] = 'independent_rectangles';
  for (const p of patches) {
    const c = p.create;
    if (c) {
      if (c.kind !== 'rect' && c.kind !== 'frame') return;
      if (c.kind === 'frame') boards.add(p.id);
      if (c.parentId && !boards.has(c.parentId)) {
        const parent = objects[c.parentId];
        if (parent?.id !== c.parentId || !board(parent) || parent.layout || !children(parent) ||
            (parent.transform && !isDeepStrictEqual(parent.transform, matrix)) ||
            (parent.transformInverse && !isDeepStrictEqual(parent.transformInverse, matrix))) return;
      }
      // Preserve the exact-coordinate contract for standalone rectangles.
      if (!withBoards) continue;
      reason = 'fixed_boards';
      const box = resize(c);
      if (!box) return;
      if (c.kind === 'frame' && c.direction) {
        if (!inFlexRange(box)) return;
        lines.set(p.id, flexLine(box, c.direction, p));
      }
      const place = c.parentId && lines.get(c.parentId);
      const geometry = place ? place(box) : box;
      if (!geometry) return;
      boxes.set(p.id, geometry);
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
      if (s.constraintsH || s.constraintsV || !children(root)?.has(p.id)) return;
    } else {
      const parent = objects[s.parentId];
      if (parent?.id !== s.parentId || !board(parent) || !children(parent)?.has(p.id)) return;
    }
    if (reason === 'independent_rectangles' && (s.type !== 'rect' || s.parentId !== rootId)) reason = 'layer_properties';
  }
  const flex = new Set(lines.keys());
  return { route: 'browserless', reason: flex.size ? 'new_flex_boards' : reason, patches, boxes, flex };
}

const matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const fills = (fillColor: string) => [{ fillColor, fillOpacity: 1 }];
export function rectangle(id: string, name: string, color: string, box: Geometry | Box) {
  const { x, y, width, height } = box;
  const { x1, y1, x2, y2 } = 'corners' in box ? box.corners : { x1: x, y1: y, x2: x + width, y2: y + height };
  return {
    type: 'add-obj' as const, id, parentId: rootId, frameId: rootId,
    obj: {
      id, name, parentId: rootId, frameId: rootId, type: 'rect', x, y, width, height,
      rotation: 0, flipX: null, flipY: null, transform: matrix, transformInverse: matrix,
      points: [{ x: x1, y: y1 }, { x: x2, y: y1 }, { x: x2, y: y2 }, { x: x1, y: y2 }],
      selrect: { x, y, width, height, x1: x, y1: y, x2: x + width, y2: y + height },
      r1: 0, r2: 0, r3: 0, r4: 0, proportion: 1, proportionLock: false, fills: fills(color), strokes: [],
    },
  };
}

export type Change = ReturnType<typeof rectangle> | {
  type: 'mod-obj'; id: string; operations: { type: 'set'; attr: 'name' | 'fills'; val: unknown }[];
};

function addBox(plan: DirectPlan, p: Patch, ids: IdMap) {
  const c = p.create!;
  if (c.kind !== 'frame' && c.kind !== 'rect') throw new Error('Expected board or rectangle');
  const box = plan.boxes.get(p.id);
  const change = rectangle(ids[p.id], p.name!, p.color!, box ?? c);
  if (!box) return change;
  const parentId = c.parentId ? ids[c.parentId] ?? c.parentId : rootId;
  change.parentId = change.frameId = parentId;
  Object.assign(change.obj, {
    parentId, frameId: parentId,
    ...(c.kind === 'frame' && { type: 'frame', shapes: [], hideFillOnExport: false }),
    ...(c.direction && flexFields(c.direction, p)),
    ...(c.parentId && { constraintsH: 'left', constraintsV: 'top' }),
  });
  return change;
}

export function directChanges(plan: Plan) {
  if (plan.route !== 'browserless') throw new Error('Expected direct plan');
  const tempIdToRealId: IdMap = {};
  const changes: Change[] = [], flexChildren: Change[] = [];
  for (const p of plan.patches) {
    if (p.create) {
      tempIdToRealId[p.id] = randomUUID();
      const target = p.create.parentId && plan.flex.has(p.create.parentId) ? flexChildren : changes;
      target.push(addBox(plan, p, tempIdToRealId));
      continue;
    }
    const change: Change = { type: 'mod-obj', id: p.id, operations: [] };
    if (p.name !== undefined) change.operations.push({ type: 'set', attr: 'name', val: p.name });
    if (p.color) change.operations.push({ type: 'set', attr: 'fills', val: fills(p.color) });
    changes.push(change);
  }
  // Forward Flex shows the first-created child first, but stores it last.
  // All parents must exist before their children. Result IDs keep request order.
  return { changes: changes.concat(flexChildren.reverse()), tempIdToRealId };
}

// Only the requested fields can change. Include each affected parent once so
// reorderings, orphaned layers and incidental layout changes fail confirmation.
export function matchesDirectEdit(before: Snapshot, after: Snapshot, plan: DirectPlan, ids: IdMap) {
  if (before.version !== after.version) return false;
  const expected = new Map<string, Shape>([[rootId, before.objects[rootId]]]);
  const appended = new Map<string, string[]>();
  for (const p of plan.patches) {
    if (p.create) {
      const { id, parentId, obj } = addBox(plan, p, ids);
      expected.set(id, obj);
      const children = appended.get(parentId);
      if (children) children.push(id);
      else appended.set(parentId, [id]);
      continue;
    }
    const old = before.objects[p.id];
    const parent = old.parentId as string;
    if (!expected.has(parent)) expected.set(parent, before.objects[parent]);
    expected.set(p.id, { ...old, ...(p.name !== undefined && { name: p.name }), ...(p.color && { fills: fills(p.color) }) });
  }
  for (const [id, children] of appended) {
    const parent = expected.get(id) ?? before.objects[id];
    if (parent.layout === 'flex') children.reverse();
    expected.set(id, { ...parent, shapes: [...(parent.shapes as string[] ?? []), ...children] });
  }
  for (const [id, shape] of expected) {
    if (!isDeepStrictEqual(shape, after.objects[id])) return false;
  }
  return true;
}
