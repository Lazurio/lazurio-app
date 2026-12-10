// While an agent works, a dot in the icon's lower right corner says so, as the strip's label does:
// the label's attention colour, ringed in white so it shows on a light and a dark taskbar.
const DOT = { fill: [0x08, 0x47, 0xb5], ring: [0xff, 0xff, 0xff] } as const; // BGR
const SAMPLES = 4;

// Paints the dot into a premultiplied BGRA bitmap of `size` × `size`, each pixel by its coverage.
export const paintDot = (bitmap: Uint8Array, size: number): void => {
  const outer = size * 0.22;
  const ring = Math.max(1, size / 16);
  const centre = size - outer;
  for (let y = Math.floor(centre - outer); y < size; y += 1) {
    for (let x = Math.floor(centre - outer); x < size; x += 1) {
      let fill = 0;
      let white = 0;
      for (let sy = 0; sy < SAMPLES; sy += 1) {
        for (let sx = 0; sx < SAMPLES; sx += 1) {
          const distance = Math.hypot(
            x + (sx + 0.5) / SAMPLES - centre,
            y + (sy + 0.5) / SAMPLES - centre,
          );
          if (distance <= outer - ring) fill += 1;
          else if (distance <= outer) white += 1;
        }
      }
      const cover = (fill + white) / SAMPLES ** 2;
      if (cover === 0) continue;
      const at = (y * size + x) * 4;
      DOT.fill.forEach((dotColour, channel) => {
        const colour = (fill * dotColour + white * (DOT.ring[channel] ?? 0)) / SAMPLES ** 2;
        bitmap[at + channel] = Math.round(colour + (bitmap[at + channel] ?? 0) * (1 - cover));
      });
      bitmap[at + 3] = Math.round(255 * cover + (bitmap[at + 3] ?? 0) * (1 - cover));
    }
  }
};
