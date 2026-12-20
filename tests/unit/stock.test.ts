import { describe, expect, it } from 'vitest';
import {
  blanksAlong,
  mostPartsTurn,
  piecesFor,
  stockYield,
  bestTurn,
  defaultPlan,
  enclosingCircle,
  fitStock,
  leanestTurn,
  meshVolume,
  parseSize,
  parseStockPlan,
  partShape,
  partSize,
  roundUpStock,
  stockJson,
} from '../../src/stock/stock';
import { manifestJson, parseManifest } from '../../src/codec/codec';
import { initialState, reducer } from '../../src/store/state';

/** A closed box mesh, triangles facing out, from min to max. */
function boxMesh(min: number[], max: number[]) {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const positions = new Float32Array([x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1]);
  // prettier-ignore
  const indices = new Uint32Array([
    0, 2, 1, 0, 3, 2, // bottom (z0), facing −Z
    4, 5, 6, 4, 6, 7, // top
    0, 1, 5, 0, 5, 4, // y0
    2, 3, 7, 2, 7, 6, // y1
    1, 2, 6, 1, 6, 5, // x1
    3, 0, 4, 3, 4, 7, // x0
  ]);
  return { positions, indices, bbox: { min: [x0, y0, z0], max: [x1, y1, z1] } };
}

describe('stock planning', () => {
  const plate = boxMesh([5, -3, 0], [65, 37, 10]); // 60 × 40 × 10
  const part = partShape(plate);

  it('works out a closed mesh volume wherever it sits', () => {
    expect(meshVolume(plate.positions, plate.indices)).toBeCloseTo(24000, 6);
    expect(part.extent).toEqual([60, 40, 10]);
    expect(part.center).toEqual([35, 17, 5]);
  });

  it('finds the smallest circle around points', () => {
    const pts: number[] = [];
    for (let i = 0; i < 360; i += 7) pts.push(10 + 25 * Math.cos((i * Math.PI) / 180), -4 + 25 * Math.sin((i * Math.PI) / 180));
    for (let i = 0; i < 200; i++) pts.push(10 + ((i * 7) % 30) - 15, -4 + ((i * 13) % 30) - 15);
    const c = enclosingCircle(new Float64Array(pts));
    expect(c.r).toBeCloseTo(25, 3);
    expect(c.c[0]).toBeCloseTo(10, 3);
    expect(c.c[1]).toBeCloseTo(-4, 3);
    // A rectangle's circle is through its corners.
    expect(part.round[2].r * 2).toBeCloseTo(Math.hypot(60, 40), 6);
    expect(part.round[2].c).toEqual([expect.closeTo(35, 6), expect.closeTo(17, 6)]);
  });

  it('sizes a bar from the exact arcs, where the mesh has only points along them', () => {
    // A plate with R5 corners seen from above, each corner sampled at 0°, 45° and 90° only.
    const pts: number[] = [];
    const arcs: { curve: object; vertices: number[] }[] = [];
    const vertices: { point: number[] }[] = [];
    for (const [sx, sy] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) {
      const cx = 25 * sx;
      const cy = 15 * sy;
      const a0 = Math.atan2(sy, sx) - Math.PI / 4;
      for (const k of [0, 1, 2]) for (const z of [0, 10]) pts.push(cx + 5 * Math.cos(a0 + (k * Math.PI) / 4), cy + 5 * Math.sin(a0 + (k * Math.PI) / 4), z);
      vertices.push({ point: [cx + 5 * Math.cos(a0), cy + 5 * Math.sin(a0), 0] }, { point: [cx + 5 * Math.cos(a0 + Math.PI / 2), cy + 5 * Math.sin(a0 + Math.PI / 2), 0] });
      arcs.push({ curve: { type: 'circle', center: [cx, cy, 0], axisDir: [0, 0, 1], radius: 5, arcAngle: Math.PI / 2 }, vertices: [vertices.length - 2, vertices.length - 1] });
    }
    const model = { positions: new Float32Array(pts), indices: new Uint32Array(0), bbox: { min: [-30, -20, 0], max: [30, 20, 10] } };
    const exact = 2 * (Math.hypot(25, 15) + 5);
    expect(partShape(model).round[2].r * 2).toBeLessThan(exact - 0.1);
    expect(partShape({ ...model, brep: { edges: arcs, vertices } } as never).round[2].r * 2).toBeCloseTo(exact, 4);
  });

  it('measures the room on every side, the volumes and the smallest stock', () => {
    const fit = fitStock(part, { shape: 'box', size: [64, 44, 12], turn: 0, facing: 1 });
    expect(fit.part).toEqual([60, 40, 10]);
    expect(fit.room).toEqual([2, 2, 1]);
    expect(fit.fits).toBe(true);
    expect(fit.faces).toBe(true);
    expect(fit.stockVolume).toBe(64 * 44 * 12);
    expect(fit.removed).toBeCloseTo(64 * 44 * 12 - 24000, 6);
    expect(fit.smallest).toEqual([62, 42, 12]);
    const thin = fitStock(part, { shape: 'box', size: [64, 44, 10.5], turn: 0, facing: 1 });
    expect(thin.fits).toBe(true);
    expect(thin.faces).toBe(false);
    expect(fitStock(part, { shape: 'box', size: [64, 9, 64], turn: 0, facing: 1 }).fits).toBe(false);
  });

  it('turns the part to fit, and picks the leanest stock', () => {
    // Stock 12 long, 64 wide, 44 thick: the part must stand on its side.
    const plan = { shape: 'box' as const, size: [12, 64, 44], turn: 0, facing: 1 };
    const t = bestTurn(part, plan);
    expect(partSize(part, 'box', t)).toEqual([10, 60, 40]);
    expect(fitStock(part, { ...plan, turn: t }).fits).toBe(true);
    // A bar along Z needs Ø72.1 × 10 (40,800 mm³); along X, Ø41.2 × 60 (80,000 mm³).
    expect(leanestTurn(part, 'round', 0)).toBe(2);
    const bar = fitStock(part, { shape: 'round', size: [45, 70], turn: 0, facing: 1 });
    expect(bar.part[0]).toBeCloseTo(Math.hypot(40, 10), 6);
    expect(bar.room[0]).toBeCloseTo((45 - Math.hypot(40, 10)) / 2, 6);
    expect(bar.room[1]).toBe(5);
  });

  it('starts from the leanest block, rounded up the way stock is sold', () => {
    expect(defaultPlan(part, false)).toEqual({ shape: 'box', size: [62, 42, 12], turn: 0, facing: 1, kerf: 2, grip: 0 });
    const inch = defaultPlan(part, true);
    expect(inch.size.map((s) => s / 25.4)).toEqual([2.4375, 1.6875, 0.5]);
    expect(roundUpStock(25.4, true)).toBeCloseTo(25.4, 9);
    expect(roundUpStock(12.0000000001, false)).toBe(12);
  });

  it('reads typed sizes, fractions too', () => {
    expect(parseSize('62')).toBe(62);
    expect(parseSize(' 2,5 ')).toBe(2.5);
    expect(parseSize('.75')).toBe(0.75);
    expect(parseSize('1/2')).toBe(0.5);
    expect(parseSize('2 1/2')).toBe(2.5);
    expect(parseSize('2-3/4')).toBe(2.75);
    expect(parseSize('')).toBeNull();
    expect(parseSize('abc')).toBeNull();
    expect(parseSize('1/0')).toBeNull();
    expect(parseSize('-3')).toBeNull();
  });

  it('is saved with the part, and a damaged plan is dropped', () => {
    const plan = { shape: 'round' as const, size: [50.8, 80], turn: 2, facing: 0.5 };
    const m = parseManifest('{"v":1,"title":"T","units":{"display":"mm","decimals":3},"files":[],"replies":[]}');
    const back = parseManifest(manifestJson({ ...m, stock: plan }));
    expect(back.stock).toEqual(plan);
    expect(manifestJson(m)).not.toContain('stock');
    expect(parseStockPlan({ shape: 'box', size: [1, 2], turn: 0, facing: 0 })).toBeUndefined();
    expect(parseStockPlan({ shape: 'cone', size: [1, 2, 3] })).toBeUndefined();
    expect(parseStockPlan({ shape: 'box', size: [1, -2, 3] })).toBeUndefined();
    expect(parseStockPlan({ shape: 'box', size: [1, 2, 3], turn: 9, facing: -1 })).toEqual({ shape: 'box', size: [1, 2, 3], turn: 0, facing: 0 });
    expect(stockJson({ shape: 'box', size: [1 / 3, 2, 3], turn: 1, facing: 0 }).size[0]).toBe(0.333333);
  });

  it('goes when the model is closed', () => {
    let s = reducer(initialState(), { type: 'file/added', file: { id: 'a', name: 'p.step', type: 'step', bytes: 1 } });
    s = reducer(s, { type: 'manifest/stock', stock: { shape: 'box', size: [1, 2, 3], turn: 0, facing: 0 } });
    expect(s.manifest.stock).toBeDefined();
    s = reducer(s, { type: 'file/removed', id: 'a' });
    expect(s.manifest.stock).toBeUndefined();
  });

  it('lays blanks along a length with cuts between, and a grip at one end', () => {
    expect(blanksAlong(62, 62, 2)).toEqual({ n: 1, cuts: 0, leftover: 0 });
    expect(blanksAlong(100, 30, 2)).toEqual({ n: 3, cuts: 3, leftover: 4 });
    // The grip and the cut that frees the last blank come off the length first.
    expect(blanksAlong(100, 30, 2, 10)).toEqual({ n: 2, cuts: 2, leftover: 36 });
    expect(blanksAlong(20, 30, 2)).toEqual({ n: 0, cuts: 0, leftover: 20 });
    // A cut that would leave less than its own width just eats the rest.
    expect(blanksAlong(63, 62, 2)).toEqual({ n: 1, cuts: 1, leftover: 0 });
  });

  it('counts the parts from one piece, with a cut list and what is left', () => {
    const plan = { shape: 'box' as const, size: [300, 100, 12], turn: 0, facing: 1, kerf: 2, grip: 0 };
    const y = stockYield(part, plan);
    expect(y.count).toBe(8);
    expect(y.grid).toEqual([4, 2, 1]);
    expect(y.blank).toEqual([62, 42, 12]);
    expect(y.steps).toEqual([
      { dir: 0, pieces: 1, each: 4, at: 62, cuts: 4, result: [62, 100, 12] },
      { dir: 1, pieces: 4, each: 2, at: 42, cuts: 8, result: [62, 42, 12] },
    ]);
    expect(y.cuts).toBe(12);
    expect(y.leftovers).toEqual([
      { size: [44, 100, 12], count: 1, grip: false },
      { size: [62, 12, 12], count: 4 },
    ]);
    expect(y.used).toBeCloseTo((8 * 24000) / (300 * 100 * 12), 9);
    expect(stockYield(part, { ...plan, grip: 20 }).leftovers[0]).toEqual({ size: [44, 100, 12], count: 1, grip: true });
    expect(stockYield(part, { ...plan, grip: 50 }).grid).toEqual([3, 2, 1]);
    // A block gives layers through its thickness too.
    expect(stockYield(part, { ...plan, size: [300, 100, 40] }).grid).toEqual([4, 2, 3]);
    expect(stockYield(part, { ...plan, size: [50, 100, 12] }).count).toBe(0);
  });

  it('turns the part for the most parts, keeping its way when it ties', () => {
    const plan = { shape: 'box' as const, size: [130, 62, 12], turn: 0, facing: 1, kerf: 2 };
    expect(stockYield(part, plan).count).toBe(2);
    const t = mostPartsTurn(part, plan);
    expect(partSize(part, 'box', t)).toEqual([40, 60, 10]);
    expect(stockYield(part, { ...plan, turn: t }).count).toBe(3);
    expect(mostPartsTurn(part, { ...plan, size: [130, 130, 12] })).toBe(0);
  });

  it('counts blanks along a bar, and none when the bar is too thin', () => {
    const bar = { shape: 'round' as const, size: [45, 130], turn: 0, facing: 1, kerf: 2 };
    const y = stockYield(part, bar);
    expect(y.count).toBe(2);
    expect(y.steps).toEqual([{ dir: 1, pieces: 1, each: 2, at: 62, cuts: 2, result: [45, 62] }]);
    expect(y.leftovers).toEqual([{ size: [45, 2], count: 1, grip: false }]);
    expect(stockYield(part, { ...bar, size: [40, 130] }).count).toBe(0);
  });

  it('works out the pieces for a quantity', () => {
    expect(piecesFor(40, 6)).toEqual({ pieces: 7, spare: 2 });
    expect(piecesFor(12, 6)).toEqual({ pieces: 2, spare: 0 });
    expect(piecesFor(5, 0)).toBeNull();
  });

  it('saves the cut, grip and quantity with the plan', () => {
    const plan = { shape: 'box' as const, size: [300, 100, 12], turn: 1, facing: 1, kerf: 3.2, grip: 15, need: 40 };
    expect(parseStockPlan(JSON.parse(JSON.stringify(stockJson(plan))))).toEqual(plan);
    expect(parseStockPlan({ ...plan, kerf: -1, grip: 'x', need: 0.5 })).toEqual({ shape: 'box', size: [300, 100, 12], turn: 1, facing: 1 });
  });
});

