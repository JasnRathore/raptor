/** State and layout of an arrow-key list, shared by the plain terminal and the TUI. */

export const PICKER_ROWS = 10;

export function pickerStep(index: number, key: string, count: number): number {
  if (count === 0) return 0;
  if (key === "up") return (index + count - 1) % count;
  if (key === "down") return (index + 1) % count;
  if (key === "pageup") return Math.max(0, index - PICKER_ROWS);
  if (key === "pagedown") return Math.min(count - 1, index + PICKER_ROWS);
  return index;
}

/** The title, a window of items around the selection, and the key hint; each cut to `width`. */
export function pickerLines(title: string, items: readonly string[], index: number, width = 80): string[] {
  const start = Math.max(0, Math.min(index - Math.floor(PICKER_ROWS / 2), items.length - PICKER_ROWS));
  const rows = items.slice(start, start + PICKER_ROWS).map((item, i) => (start + i === index ? "› " : "  ") + item);
  const hint = "↑/↓ move · Enter choose · Esc cancel" + (items.length > PICKER_ROWS ? " · " + (index + 1) + "/" + items.length : "");
  const max = Math.max(10, width - 1);
  return [title, ...rows, hint].map((line) => {
    const flat = line.replace(/[\x00-\x1f\x7f]+/g, " ");
    return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
  });
}
