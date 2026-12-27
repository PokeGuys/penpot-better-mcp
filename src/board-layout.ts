export type Geometry = { x: number; y: number; width: number; height: number };

// The 2.20 plugin sets x/y on a 100 × 100 box, then resizes with a
// single-precision matrix. Tiny rounding differences can change PNG bounds.
export function resize({ x, y, width, height }: Geometry) {
  function axis(origin: number, size: number) {
    const ratio = size / 100;
    const scale = Math.fround(ratio);
    const start = origin * scale + Math.fround(origin * (1 - ratio));
    // The editor can skip nearly-identity transforms. Reject ambiguous
    // geometry before submission, including drift outside our readback bounds.
    if ((size !== 100 && Math.abs(size - 100) < 0.1) ||
        Math.abs(start - origin) > Math.max(.001, Math.abs(origin) * 1e-6)) return;
    return { start: start || 0, size: 100 * scale };
  }
  const h = axis(x, width), v = axis(y, height);
  if (h && v) return { x: h.start, y: v.start, width: h.size, height: v.size };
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

export function flexLine(frame: Geometry, direction: Direction, gaps: Gaps) {
  const row = direction === 'row';
  const gap = (row ? gaps.columnGap : gaps.rowGap) ?? 0;
  let offset = 0, drift = 0;
  return (child: Geometry) => {
    const dx = row ? offset : 0, dy = row ? 0 : offset;
    if (!inFlexRange(child) || dx + child.width > frame.width + .001 || dy + child.height > frame.height + .001 ||
        Math.abs(frame.x + dx - child.x) > flexLimit || Math.abs(frame.y + dy - child.y) > flexLimit)
      return;
    // Rounding can accumulate on the main axis as the editor appends each
    // child. Budget one float32 step at the largest coordinate of each move.
    const from = row ? child.x : child.y;
    const to = (row ? frame.x : frame.y) + offset;
    const size = row ? child.width : child.height;
    const magnitude = Math.max(1, Math.abs(from), Math.abs(from + size), Math.abs(to), Math.abs(to + size), Math.abs(to - from));
    drift += 2 ** (Math.floor(Math.log2(magnitude)) - 23);
    if (drift >= .001) return;
    offset += size + gap;
    // The plugin resizes before appending. Move that box to the next slot
    // using a float translation, then derive its bounds and corners there.
    const x = translate(child.x, frame.x + dx);
    const y = translate(child.y, frame.y + dy);
    return { ...child, x, y };
  };
}

function translate(origin: number, target: number) {
  return origin + Math.fround(Math.fround(target) - Math.fround(origin));
}
