// The solids a scene is made of, and the distances between them.
//
// Every solid is one of two kinds:
//   prism   an upright solid: a footprint in the ground plane (a convex polygon or a circle),
//           extruded from y0 to y1. Boxes turned about the vertical axis and cylinders.
//   ball    a sphere: centre [x, y, z] and radius.
// Positions are [x, y, z] in metres, y up. A footprint lives in the (x, z) plane.
//
// gap(a, b) is the distance between two solids when they are apart (positive) and minus the depth
// they go into each other when they overlap (negative), so one number answers "touching?",
// "floating?" and "intersecting?".

export const TOLERANCE = 0.001;

/** A footprint: { type: 'poly', points: [[x, z], ...] } counter-clockwise, or { type: 'circle', c: [x, z], r }. */
export function rectFootprint(cx, cz, w, d, turnDeg) {
  const a = (turnDeg * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const hw = w / 2;
  const hd = d / 2;
  // Turning is counter-clockwise seen from above (+y), which maps +x towards -z.
  const corner = (x, z) => [cx + x * cos + z * sin, cz - x * sin + z * cos];
  return { type: 'poly', points: [corner(-hw, -hd), corner(-hw, hd), corner(hw, hd), corner(hw, -hd)] };
}

export function circleFootprint(cx, cz, r) {
  return { type: 'circle', c: [cx, cz], r };
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const len = (a) => Math.hypot(a[0], a[1]);

function segmentDistance(p, a, b) {
  const ab = sub(b, a);
  const t = Math.max(0, Math.min(1, dot(sub(p, a), ab) / (dot(ab, ab) || 1)));
  return len(sub(p, [a[0] + ab[0] * t, a[1] + ab[1] * t]));
}

function edges(poly) {
  const pts = poly.points;
  return pts.map((p, i) => [p, pts[(i + 1) % pts.length]]);
}

/** Whether a point is inside a footprint, edges included. */
export function contains(f, p) {
  if (f.type === 'circle') return len(sub(p, f.c)) <= f.r + 1e-9;
  let sign = 0;
  for (const [a, b] of edges(f)) {
    const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    if (Math.abs(cross) < 1e-12) continue;
    const s = Math.sign(cross);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/** Distance from a point to a footprint's edge: positive outside, negative inside (depth). */
export function pointGap(f, p) {
  if (f.type === 'circle') return len(sub(p, f.c)) - f.r;
  const d = Math.min(...edges(f).map(([a, b]) => segmentDistance(p, a, b)));
  return contains(f, p) ? -d : d;
}

function project(f, axis) {
  if (f.type === 'circle') {
    const c = dot(f.c, axis);
    return [c - f.r, c + f.r];
  }
  let min = Infinity;
  let max = -Infinity;
  for (const p of f.points) {
    const v = dot(p, axis);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return [min, max];
}

function axesOf(f) {
  return edges(f).map(([a, b]) => {
    const e = sub(b, a);
    const l = len(e) || 1;
    return [-e[1] / l, e[0] / l];
  });
}

/** Two footprints: distance apart (positive) or minus their overlap depth (negative). */
export function footprintGap(a, b) {
  if (a.type === 'circle' && b.type === 'circle') return len(sub(a.c, b.c)) - a.r - b.r;
  if (a.type === 'circle') return footprintGap(b, a);
  if (b.type === 'circle') {
    const g = pointGap(a, b.c);
    return g - b.r;
  }
  // Two convex polygons. Overlapping: the depth is the shortest move that parts them, the smallest
  // over the separating axes of the move along that axis.
  let depth = Infinity;
  for (const axis of [...axesOf(a), ...axesOf(b)]) {
    const [a0, a1] = project(a, axis);
    const [b0, b1] = project(b, axis);
    const overlap = Math.min(a1 - b0, b1 - a0);
    if (overlap < 0) {
      // Apart. The true distance is the closest pair of a corner and an edge.
      let d = Infinity;
      for (const p of a.points) for (const [s, e] of edges(b)) d = Math.min(d, segmentDistance(p, s, e));
      for (const p of b.points) for (const [s, e] of edges(a)) d = Math.min(d, segmentDistance(p, s, e));
      return d;
    }
    depth = Math.min(depth, overlap);
  }
  return -depth;
}

function intervalGap(a0, a1, b0, b1) {
  return Math.max(a0 - b1, b0 - a1);
}

/**
 * Distance between two solids (positive), or minus the depth of their overlap (negative). The depth
 * is the shortest move that parts them, so "move one of them at least this far" is true.
 */
export function gap(a, b) {
  if (a.kind === 'ball' && b.kind === 'ball') {
    return Math.hypot(a.c[0] - b.c[0], a.c[1] - b.c[1], a.c[2] - b.c[2]) - a.r - b.r;
  }
  if (a.kind === 'ball') return gap(b, a);
  if (b.kind === 'ball') {
    const c = b.c;
    const dy = c[1] < a.y0 ? a.y0 - c[1] : c[1] > a.y1 ? c[1] - a.y1 : 0;
    const d2 = pointGap(a.footprint, [c[0], c[2]]);
    if (dy > 0 || d2 > 0) return Math.hypot(dy, Math.max(d2, 0)) - b.r;
    // The centre is inside the prism.
    const inside = Math.min(c[1] - a.y0, a.y1 - c[1], -d2);
    return -(b.r + inside);
  }
  const gy = intervalGap(a.y0, a.y1, b.y0, b.y1);
  const g2 = footprintGap(a.footprint, b.footprint);
  if (gy > 0 || g2 > 0) return Math.hypot(Math.max(gy, 0), Math.max(g2, 0));
  return Math.max(gy, g2);
}

/** The lowest and highest y of a solid. */
export function heightRange(s) {
  return s.kind === 'ball' ? [s.c[1] - s.r, s.c[1] + s.r] : [s.y0, s.y1];
}

/** The top of a solid straight above a ground point, or null when the point is not under it. */
export function topAt(s, p) {
  if (s.kind === 'ball') {
    const d = Math.hypot(p[0] - s.c[0], p[1] - s.c[2]);
    return d <= s.r + 1e-9 ? s.c[1] + Math.sqrt(Math.max(0, s.r * s.r - d * d)) : null;
  }
  return contains(s.footprint, p) ? s.y1 : null;
}

/** How far a ground point is outside a solid's footprint (0 when under it). */
export function distanceOutside(s, p) {
  if (s.kind === 'ball') return Math.max(0, Math.hypot(p[0] - s.c[0], p[1] - s.c[2]) - s.r);
  return Math.max(0, pointGap(s.footprint, p));
}

/**
 * Whether one solid's base sits over another's footprint by more than the tolerance: the base of a
 * prism is its footprint, the base of a ball the point it rests on.
 */
export function baseOver(base, under) {
  if (base.kind === 'ball') return topAt(under, [base.c[0], base.c[2]]) !== null;
  if (under.kind === 'ball') return contains(base.footprint, [under.c[0], under.c[2]]);
  return footprintGap(base.footprint, under.footprint) < -TOLERANCE;
}

/** The ground-plane bounds of a solid: [minX, minZ, maxX, maxZ]. */
export function bounds2d(s) {
  if (s.kind === 'ball') return [s.c[0] - s.r, s.c[2] - s.r, s.c[0] + s.r, s.c[2] + s.r];
  const f = s.footprint;
  if (f.type === 'circle') return [f.c[0] - f.r, f.c[1] - f.r, f.c[0] + f.r, f.c[1] + f.r];
  const xs = f.points.map((p) => p[0]);
  const zs = f.points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
}

/** How much room `solids` take up together: [width (x), height (y), depth (z)] in metres. */
export function extent(solids) {
  const b = solids.map(bounds2d);
  const h = solids.map(heightRange);
  return [
    Math.max(...b.map((x) => x[2])) - Math.min(...b.map((x) => x[0])),
    Math.max(...h.map((x) => x[1])) - Math.min(...h.map((x) => x[0])),
    Math.max(...b.map((x) => x[3])) - Math.min(...b.map((x) => x[1])),
  ];
}

/** A length in metres as a report prints it: millimetre precision, no trailing zeros. */
export function m(x) {
  const r = Math.round(x * 1000) / 1000;
  return String(Object.is(r, -0) ? 0 : r);
}
