export type Geometry = { x: number; y: number; width: number; height: number };
export type Box = Geometry & { corners: { x1: number; y1: number; x2: number; y2: number } };

// The 2.20 plugin sets x/y on a 100 × 100 box, then resizes with a
// single-precision matrix. Tiny rounding differences can change PNG bounds.
export function resize({ x, y, width, height }: Geometry) {
  function axis(origin: number, size: number) {
    const ratio = size / 100;
    const scale = Math.fround(ratio);
    const translation = Math.fround(origin * (1 - ratio));
    const first = origin * scale + translation;
    const last = (origin + 100) * scale + translation;
    // The points keep the transformed endpoints. The selection rectangle is
    // reconstructed separately from their center and distance.
    const length = last - first;
    const start = (first + last) / 2 - length / 2;
    // The editor can skip nearly-identity transforms. Reject ambiguous
    // geometry before submission, including drift outside our readback bounds.
    if ((size !== 100 && Math.abs(size - 100) < 0.1) ||
        Math.abs(start - origin) > Math.max(.001, Math.abs(origin) * 1e-6)) return;
    return { start, first, last, length };
  }
  const h = axis(x, width), v = axis(y, height);
  if (h && v) return {
    x: h.start, y: v.start, width: h.length, height: v.length,
    corners: { x1: h.first, y1: v.first, x2: h.last, y2: v.last },
  };
}

// For fresh, fixed-size, single-line Flex boards only. There is no layout
// import path for existing containers or content-sized children.
type Direction = 'row' | 'column';
type Gaps = { rowGap?: number; columnGap?: number };

export function flexFields(direction: Direction, { rowGap = 0, columnGap = 0 }: Gaps) {
  return {
    layout: 'flex', layoutFlexDir: direction, layoutGapType: 'multiple', layoutGap: { rowGap, columnGap },
    layoutPaddingType: 'simple', layoutPadding: { p1: 0, p2: 0, p3: 0, p4: 0 }, layoutWrapType: 'nowrap',
    layoutAlignItems: 'start', layoutJustifyContent: 'start', layoutAlignContent: 'stretch',
  };
}

// Limit the range of single-precision translations. Larger and overflowing
// layouts are left to Penpot during preflight.
const flexLimit = 4096;
export function inFlexRange(box: Geometry) {
  return Math.abs(box.x) + box.width <= flexLimit && Math.abs(box.y) + box.height <= flexLimit;
}

// Penpot 2.20 projects the child's corners into the board's coordinate system
// before measuring them (render-wasm/src/math.rs, Bounds::with_points). Even
// for axis-aligned boxes the intermediate float32 roundings affect later slots.
const f32 = Math.fround;
function projection(origin: number, span: number, cross: number) {
  const area = f32(span * cross);
  return (point: number) => {
    const distance = f32(f32(point) - origin);
    const ratio = f32(f32(distance * cross) / area);
    return f32(origin + f32(span * ratio));
  };
}

export function flexLine(frame: Geometry, direction: Direction, gaps: Gaps) {
  const row = direction === 'row';
  const gap = (row ? gaps.columnGap : gaps.rowGap) ?? 0;
  const left = f32(frame.x), top = f32(frame.y);
  const width = f32(f32(frame.x + frame.width) - left);
  const height = f32(f32(frame.y + frame.height) - top);
  const horizontal = projection(left, width, height);
  const vertical = projection(top, height, width);
  // The final intersection starts on the horizontal edge and projects Y again.
  const projectY = (y: number) => vertical(vertical(y));
  let x = left, y = top, used = 0;
  return (child: Box) => {
    if (!inFlexRange(child) || (row ? used : 0) + child.width > frame.width + .001 ||
        (row ? 0 : used) + child.height > frame.height + .001) return;
    used += (row ? child.width : child.height) + gap;
    const x1 = horizontal(child.x), y1 = projectY(child.y);
    const dx = f32(x - x1), dy = f32(y - y1);
    // Match the editor's per-child advance from the projected bounds.
    if (row) {
      const extent = f32(horizontal(child.x + child.width) - x1);
      x = f32(x + f32(extent + gap));
    } else {
      const extent = f32(projectY(child.y + child.height) - y1);
      y = f32(y + f32(extent + gap));
    }
    if (Math.max(Math.abs(dx), Math.abs(dy)) <= f32(.01)) return child;
    const movedX = child.x + dx, movedY = child.y + dy;
    const { x1: left, y1: top, x2: right, y2: bottom } = child.corners;
    return {
      x: movedX, y: movedY,
      width: child.x + child.width + dx - movedX, height: child.y + child.height + dy - movedY,
      corners: { x1: left + dx, y1: top + dy, x2: right + dx, y2: bottom + dy },
    };
  };
}
