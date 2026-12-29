const METRIC_COUNT = 4;
const STRIP_SIZE = { width: 62, height: 44 * METRIC_COUNT };
const { width: STRIP_WIDTH, height: STRIP_HEIGHT } = STRIP_SIZE;
const EDGE_INSET = 9;
const TITLE_CLEARANCE = 68;
const BOTTOM_CLEARANCE = 28;
const GAP = 6;

const right = (rect) => rect.x + rect.width;
const bottom = (rect) => rect.y + rect.height;
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

function intersection(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(right(a), right(b)) - x;
  const height = Math.min(bottom(a), bottom(b)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function stripBounds(frame, workArea, controls) {
  const top = Math.max(workArea.y, frame.y + TITLE_CLEARANCE);
  const end = Math.min(bottom(workArea), bottom(frame) - BOTTOM_CLEARANCE);
  if (end - top < STRIP_HEIGHT || frame.width < 270) return null;

  const desired = frame.y + (frame.height - STRIP_HEIGHT) / 2;
  const outside = right(frame) + GAP;
  if (outside >= workArea.x && outside + STRIP_WIDTH <= right(workArea)) {
    return { x: outside, y: Math.round(clamp(desired, top, end - STRIP_HEIGHT)), width: STRIP_WIDTH, height: STRIP_HEIGHT };
  }

  const x = Math.min(right(frame), right(workArea)) - EDGE_INSET - STRIP_WIDTH;
  if (x < Math.max(workArea.x, frame.x) + 200) return null;
  const occupied = controls
    .filter((rect) => right(rect) + GAP > x && rect.x - GAP < x + STRIP_WIDTH)
    .map((rect) => ({ top: Math.max(top, rect.y - GAP), end: Math.min(end, bottom(rect) + GAP) }))
    .filter((span) => span.top < span.end)
    .sort((a, b) => a.top - b.top);

  let cursor = top;
  let best = null;
  for (const span of [...occupied, { top: end, end }]) {
    if (span.top - cursor >= STRIP_HEIGHT) {
      const y = Math.round(clamp(desired, cursor, span.top - STRIP_HEIGHT));
      if (best === null || Math.abs(y - desired) < Math.abs(best - desired)) best = y;
    }
    cursor = Math.max(cursor, span.end);
  }
  return best === null ? null : { x, y: best, width: STRIP_WIDTH, height: STRIP_HEIGHT };
}

function overlayPlacement(target, screen) {
  const candidates = screen.getAllDisplays().flatMap(({ bounds, workArea }) => {
    const physical = screen.dipToScreenRect(null, bounds);
    const visible = intersection(target.frame, physical);
    return visible ? [{ physical, visible, workArea }] : [];
  });
  candidates.sort((a, b) => right(b.visible) - right(a.visible) || b.visible.height - a.visible.height);
  for (const { physical, visible, workArea } of candidates) {
    // Convert only the part on this display so a mixed-DPI rectangle uses one scale.
    const frame = screen.screenToDipRect(null, visible);
    const controls = target.controls.flatMap((control) => {
      const clipped = intersection(control, physical);
      return clipped ? [screen.screenToDipRect(null, clipped)] : [];
    });
    const strip = stripBounds(frame, workArea, controls);
    if (strip) return { strip, frame, workArea };
  }
  return null;
}

function detailBounds({ strip, frame, workArea }, index) {
  const height = index === 2 ? 176 : 154;
  const left = Math.max(frame.x, workArea.x);
  const end = Math.min(strip.x, right(frame), right(workArea)) - GAP;
  const width = Math.min(292, end - left);
  const top = Math.max(frame.y + TITLE_CLEARANCE, workArea.y);
  const endY = Math.min(bottom(frame), bottom(workArea));
  if (width < 200 || endY - top < height) return null;
  const center = strip.y + strip.height * (index + 0.5) / METRIC_COUNT;
  const y = Math.round(clamp(center - height / 2, top, endY - height));
  return { x: end - width, y, width, height };
}

function containsPoint(rect, { x, y }) {
  return x >= rect.x && x < right(rect) && y >= rect.y && y < bottom(rect);
}

module.exports = { METRIC_COUNT, STRIP_SIZE, overlayPlacement, detailBounds, containsPoint };
