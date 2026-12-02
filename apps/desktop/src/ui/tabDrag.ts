// A tab dragged along the strip (TabStrip.tsx), as plain numbers: where it drops, how far each
// other tab steps aside meanwhile, and how fast the strip scrolls under it. The tabs' places are
// measured once, when the drag starts, from the left of the strip's content, so a scroll of the
// strip does not move them.

export interface Slot {
  readonly left: number;
  readonly width: number;
}

// How far the dragged tab may go: from the first tab's left edge to the last tab's right edge.
export const clampedOffset = (slots: ReadonlyArray<Slot>, from: number, offset: number): number => {
  const dragged = slots[from];
  const first = slots[0];
  const last = slots.at(-1);
  if (dragged === undefined || first === undefined || last === undefined) return 0;
  const min = first.left - dragged.left;
  const max = last.left + last.width - (dragged.left + dragged.width);
  return Math.max(min, Math.min(max, offset));
};

// The place the dragged tab drops at, from 0 at the left: after every other tab whose middle its
// own middle reached. Dragged as far as it goes, its middle meets the last tab's (or the first
// tab's) middle, so meeting a middle counts on the side it moves towards.
export const dropIndex = (slots: ReadonlyArray<Slot>, from: number, offset: number): number => {
  const dragged = slots[from];
  if (dragged === undefined) return from;
  const middle = dragged.left + dragged.width / 2 + offset;
  return slots.filter((slot, index) => {
    const other = slot.left + slot.width / 2;
    return index < from ? other < middle : index > from && other <= middle;
  }).length;
};

// How far another tab steps aside while the dragged one would drop at `to`: by the dragged tab's
// width and the gap, towards the place the dragged tab left.
export const stepAside = (index: number, from: number, to: number, step: number): number => {
  if (index > from && index <= to) return -step;
  if (index < from && index >= to) return step;
  return 0;
};

// The ids in their new order once the tab at `from` drops at `to`.
export const reordered = <T>(items: ReadonlyArray<T>, from: number, to: number): Array<T> => {
  const item = items[from];
  if (item === undefined) return [...items];
  const rest = items.filter((_, index) => index !== from);
  const at = Math.max(0, Math.min(to, rest.length));
  return [...rest.slice(0, at), item, ...rest.slice(at)];
};

// How far the strip scrolls in one frame while the pointer is near or past one of its edges, so a
// tab can go to a place out of view: faster the nearer the edge, at most `max`, and 0 between.
export const edgeScroll = (
  x: number,
  left: number,
  right: number,
  edge: number,
  max: number,
): number => {
  const ratio =
    x < left + edge
      ? (x - (left + edge)) / edge
      : x > right - edge
        ? (x - (right - edge)) / edge
        : 0;
  return Math.round(Math.max(-1, Math.min(1, ratio)) * max);
};
