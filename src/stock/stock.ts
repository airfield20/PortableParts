/**
 * Stock planning, step 1 (owner, 2026-12-20): a plate or block (length × width × thickness) or a
 * round bar (diameter × length), and how the open part sits in it. Pure functions, all in mm, so
 * they run in unit tests.
 *
 * A block's orientations are the six ways of choosing which of the part's X, Y and Z runs along the
 * stock's length, width and thickness (turning a part 90° about an axis swaps two of them, so the 24
 * square-on rotations come down to these six for fitting in a box). A round bar's orientations are
 * the three axes that can run along the bar; the diameter needed is the smallest circle around the
 * part seen end on.
 */

export type StockShape = 'box' | 'round';

/** The stock and how the part sits in it, saved with the part as `manifest.stock`. */
export interface StockPlan {
  shape: StockShape;
  /** Box: length, width, thickness. Round: diameter, length. Millimetres. */
  size: number[];
  /** Which way the part sits: an index into BOX_TURNS (0–5) or the bar's axis (0–2, X, Y, Z). */
  turn: number;
  /** Material to face off each side, millimetres. */
  facing: number;
}

/** Part axes along the stock's length, width and thickness. */
export const BOX_TURNS: readonly (readonly [number, number, number])[] = [
  [0, 1, 2],
  [1, 0, 2],
  [0, 2, 1],
  [2, 0, 1],
  [1, 2, 0],
  [2, 1, 0],
];

export const AXIS_NAMES = ['X', 'Y', 'Z'] as const;

/** Biggest stock size accepted (mm): 100 m. */
export const STOCK_MAX = 100_000;

/** The part's volume from its closed triangle mesh (mm³), by signed tetrahedra from the origin. */
export function meshVolume(positions: ArrayLike<number>, indices: ArrayLike<number>): number {
  let v = 0;
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;
    const ax = positions[a], ay = positions[a + 1], az = positions[a + 2];
    const bx = positions[b], by = positions[b + 1], bz = positions[b + 2];
    const cx = positions[c], cy = positions[c + 1], cz = positions[c + 2];
    v += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return Math.abs(v) / 6;
}

export interface Circle {
  c: [number, number];
  r: number;
}

function circle2(ax: number, ay: number, bx: number, by: number): Circle {
  const c: [number, number] = [(ax + bx) / 2, (ay + by) / 2];
  return { c, r: Math.hypot(ax - c[0], ay - c[1]) };
}

function circle3(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): Circle {
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-12) {
    // In a line: the circle on the two farthest apart.
    const ab = circle2(ax, ay, bx, by);
    const ac = circle2(ax, ay, cx, cy);
    const bc = circle2(bx, by, cx, cy);
    return ab.r >= ac.r && ab.r >= bc.r ? ab : ac.r >= bc.r ? ac : bc;
  }
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  return { c: [ux, uy], r: Math.hypot(ax - ux, ay - uy) };
}

/**
 * The smallest circle around points (x, y pairs): Welzl's algorithm, in its loop form, over the
 * points in a fixed shuffled order (expected linear time; the same answer every time).
 */
export function enclosingCircle(xy: Float64Array): Circle {
  const n = xy.length / 2;
  if (n === 0) return { c: [0, 0], r: 0 };
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  let seed = 0x9e3779b9;
  for (let i = n - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = seed % (i + 1);
    const t = order[i];
    order[i] = order[j];
    order[j] = t;
  }
  const X = (i: number) => xy[order[i] * 2];
  const Y = (i: number) => xy[order[i] * 2 + 1];
  const eps = 1e-7;
  const inside = (c: Circle, i: number) => Math.hypot(X(i) - c.c[0], Y(i) - c.c[1]) <= c.r * (1 + eps) + eps;
  let c: Circle = { c: [X(0), Y(0)], r: 0 };
  for (let i = 1; i < n; i++) {
    if (inside(c, i)) continue;
    c = { c: [X(i), Y(i)], r: 0 };
    for (let j = 0; j < i; j++) {
      if (inside(c, j)) continue;
      c = circle2(X(i), Y(i), X(j), Y(j));
      for (let k = 0; k < j; k++) {
        if (inside(c, k)) continue;
        c = circle3(X(i), Y(i), X(j), Y(j), X(k), Y(k));
      }
    }
  }
  return c;
}

/** What stock planning needs to know about the part, worked out once per model. */
export interface PartShape {
  /** Box size along X, Y, Z (mm). */
  extent: [number, number, number];
  /** Box centre. */
  center: [number, number, number];
  volume: number;
  /** For a bar along X, Y or Z: the smallest circle around the part seen end on (in the other two axes, in order). */
  round: [Circle, Circle, Circle];
}

/** An arc or circle of the exact geometry: enough to find its point farthest from somewhere. */
interface Arc {
  center: number[];
  axisDir: number[];
  radius: number;
  arcAngle: number;
  ends: number[][];
}

/**
 * The smallest circle around the part seen end on along an axis. The mesh only has points along
 * each curve, so a rounded corner's farthest point can fall between two of them and the bar would
 * come out a hair small; arcs square to the axis add their exact farthest point, found again from the
 * new centre until it settles.
 */
function roundAbout(p: ArrayLike<number>, n: number, axis: number, arcs: Arc[]): Circle {
  const [u, v] = axis === 0 ? [1, 2] : axis === 1 ? [0, 2] : [0, 1];
  const square = arcs.filter((a) => Math.abs(a.axisDir[axis]) > 0.9999);
  const angle = (ax: number, ay: number, bx: number, by: number) => Math.acos(Math.max(-1, Math.min(1, (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by) || 1))));
  let extra: number[] = [];
  let c: Circle | null = null;
  for (let round = 0; round < 4; round++) {
    const xy = new Float64Array(n * 2 + extra.length);
    for (let i = 0; i < n; i++) {
      xy[i * 2] = p[i * 3 + u];
      xy[i * 2 + 1] = p[i * 3 + v];
    }
    xy.set(extra, n * 2);
    const next = enclosingCircle(xy);
    if (c && Math.abs(next.r - c.r) < 1e-9 && Math.hypot(next.c[0] - c.c[0], next.c[1] - c.c[1]) < 1e-9) return next;
    c = next;
    if (!square.length) return c;
    extra = [];
    for (const a of square) {
      const ox = a.center[u] - c.c[0];
      const oy = a.center[v] - c.c[1];
      const d = Math.hypot(ox, oy);
      // A circle centred on the bar's axis: every point is as far out.
      if (d < 1e-9) continue;
      const qx = ox / d;
      const qy = oy / d;
      let on = a.arcAngle >= 2 * Math.PI - 1e-9;
      if (!on && a.ends.length === 2) {
        const [e1, e2] = a.ends.map((e) => [e[u] - a.center[u], e[v] - a.center[v]]);
        const sum = angle(qx, qy, e1[0], e1[1]) + angle(qx, qy, e2[0], e2[1]);
        on = a.arcAngle <= Math.PI ? sum <= a.arcAngle + 1e-6 : sum > 2 * Math.PI - a.arcAngle + 1e-6;
      }
      if (on) extra.push(a.center[u] + qx * a.radius, a.center[v] + qy * a.radius);
    }
  }
  return c!;
}

type BrepLike = { edges: { curve: { type: string; center?: number[]; axisDir?: number[]; radius?: number; arcAngle?: number }; vertices: number[] }[]; vertices: { point: number[] }[] };

export function partShape(model: { positions: ArrayLike<number>; indices: ArrayLike<number>; bbox: { min: number[]; max: number[] }; brep?: BrepLike }): PartShape {
  const { min, max } = model.bbox;
  const extent: [number, number, number] = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const center: [number, number, number] = [(max[0] + min[0]) / 2, (max[1] + min[1]) / 2, (max[2] + min[2]) / 2];
  const p = model.positions;
  const n = Math.floor(p.length / 3);
  const arcs: Arc[] = [];
  for (const e of model.brep?.edges ?? []) {
    const c = e.curve;
    if (c.type !== 'circle' || !c.center || !c.axisDir || !(c.radius! > 0)) continue;
    const ends = e.vertices.map((i) => model.brep!.vertices[i]?.point).filter((q): q is number[] => !!q);
    arcs.push({ center: c.center, axisDir: c.axisDir, radius: c.radius!, arcAngle: c.arcAngle ?? 2 * Math.PI, ends });
  }
  const round = [0, 1, 2].map((axis) => roundAbout(p, n, axis, arcs)) as [Circle, Circle, Circle];
  return { extent, center, volume: meshVolume(p, model.indices), round };
}

/** The part's size along the stock's own directions for a turn: box L, W, T; round Ø, length. */
export function partSize(part: PartShape, shape: StockShape, turn: number): number[] {
  if (shape === 'box') {
    const t = BOX_TURNS[turn] ?? BOX_TURNS[0];
    return [part.extent[t[0]], part.extent[t[1]], part.extent[t[2]]];
  }
  const a = turn >= 0 && turn <= 2 ? turn : 0;
  return [part.round[a].r * 2, part.extent[a]];
}

export function turnCount(shape: StockShape): number {
  return shape === 'box' ? BOX_TURNS.length : 3;
}

export function stockVolume(plan: Pick<StockPlan, 'shape' | 'size'>): number {
  const s = plan.size;
  return plan.shape === 'box' ? s[0] * s[1] * s[2] : Math.PI * (s[0] / 2) ** 2 * s[1];
}

export interface StockFit {
  /** The part's size along each stock direction (box L, W, T; round Ø, length). */
  part: number[];
  /** Room on each side along each direction: (stock − part) / 2. For a bar, the first is radial. */
  room: number[];
  fits: boolean;
  /** Every side has at least the facing allowance. */
  faces: boolean;
  stockVolume: number;
  partVolume: number;
  /** Stock volume − part volume, and as a share of the stock (0–1). */
  removed: number;
  removedShare: number;
  /** The smallest stock that holds the part with the facing allowance on every side, this way round. */
  smallest: number[];
}

/** How the part fits the plan's stock, sitting as the plan says. */
export function fitStock(part: PartShape, plan: StockPlan): StockFit {
  const ps = partSize(part, plan.shape, plan.turn);
  const room = ps.map((p, i) => (plan.size[i] - p) / 2);
  const tol = 1e-6;
  const sv = stockVolume(plan);
  const removed = sv - part.volume;
  return {
    part: ps,
    room,
    fits: room.every((r) => r >= -tol),
    faces: room.every((r) => r >= plan.facing - tol),
    stockVolume: sv,
    partVolume: part.volume,
    removed,
    removedShare: sv > 0 ? removed / sv : 0,
    smallest: ps.map((p) => p + 2 * plan.facing),
  };
}

/**
 * The best way for the part to sit in the plan's stock: of the turns where it fits, the one leaving
 * the most room on its tightest side; when none fits, the one that misses by the least.
 */
export function bestTurn(part: PartShape, plan: StockPlan): number {
  let best = 0;
  let bestScore = -Infinity;
  for (let t = 0; t < turnCount(plan.shape); t++) {
    const room = fitStock(part, { ...plan, turn: t }).room;
    const score = Math.min(...room);
    if (score > bestScore + 1e-9) {
      best = t;
      bestScore = score;
    }
  }
  return best;
}

/** The turn needing the least stock (smallest volume with the facing allowance). */
export function leanestTurn(part: PartShape, shape: StockShape, facing: number): number {
  let best = 0;
  let bestV = Infinity;
  for (let t = 0; t < turnCount(shape); t++) {
    const size = partSize(part, shape, t).map((p) => p + 2 * facing);
    const v = stockVolume({ shape, size });
    if (v < bestV - 1e-9) {
      best = t;
      bestV = v;
    }
  }
  return best;
}

/** Round a stock size up to a whole step (1 mm, or 1/16 in), the way stock is sold. */
export function roundUpStock(mm: number, inches: boolean): number {
  const step = inches ? 25.4 / 16 : 1;
  return Math.ceil(mm / step - 1e-9) * step;
}

/** A first plan for a part with no stock saved: the leanest block, rounded up, with a little facing. */
export function defaultPlan(part: PartShape, inches: boolean, shape: StockShape = 'box'): StockPlan {
  const facing = inches ? 25.4 / 32 : 1;
  const turn = leanestTurn(part, shape, facing);
  const size = partSize(part, shape, turn).map((p) => roundUpStock(p + 2 * facing, inches));
  return { shape, size, turn, facing };
}

/** A saved plan, checked: anything malformed is dropped (undefined). */
export function parseStockPlan(v: unknown): StockPlan | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const shape = o.shape === 'box' || o.shape === 'round' ? o.shape : null;
  if (!shape) return undefined;
  const n = shape === 'box' ? 3 : 2;
  const ok = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0 && x <= STOCK_MAX;
  if (!Array.isArray(o.size) || o.size.length !== n || !o.size.every(ok)) return undefined;
  const turn = Number.isInteger(o.turn) && (o.turn as number) >= 0 && (o.turn as number) < turnCount(shape) ? (o.turn as number) : 0;
  const facing = typeof o.facing === 'number' && Number.isFinite(o.facing) && o.facing >= 0 && o.facing <= STOCK_MAX ? o.facing : 0;
  return { shape, size: (o.size as number[]).slice(), turn, facing };
}

/** The plan as saved, with sizes rounded to a nanometre so the same plan always encodes the same way. */
export function stockJson(p: StockPlan): StockPlan {
  const r = (x: number) => Math.round(x * 1e6) / 1e6;
  return { shape: p.shape, size: p.size.map(r), turn: p.turn, facing: r(p.facing) };
}

/**
 * A typed size: "62", "62.5", "2,5" (a decimal comma), or a fraction such as "1/2" or "2 1/2"
 * (inch stock is sold that way). Null when it isn't a number.
 */
export function parseSize(text: string): number | null {
  const t = text.trim().replace(',', '.');
  let m = /^(\d+(?:\.\d*)?|\.\d+)$/.exec(t);
  if (m) return Number(m[1]);
  m = /^(?:(\d+)[\s-]+)?(\d+)\s*\/\s*(\d+)$/.exec(t);
  if (m && Number(m[3]) > 0) return (m[1] ? Number(m[1]) : 0) + Number(m[2]) / Number(m[3]);
  return null;
}
