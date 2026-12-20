/**
 * The Stock tab (owner, 2026-12-20; step 1 of stock planning): choose a plate or block, or a round
 * bar, see the part inside it (the stock drawn see-through), turn the part to sit the best way, and
 * read whether it fits, the room on every side, and how much material comes off. Sizes are typed in
 * the part's units; the plan is saved with the part (`manifest.stock`).
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { BoxGeometry, BufferAttribute, BufferGeometry, CylinderGeometry, DoubleSide, EdgesGeometry, Group, InstancedMesh, LineBasicMaterial, LineSegments, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial } from 'three';
import { store, useStore } from '../store/store';
import { modelContent } from '../store/content';
import { shownModelId, type Units } from '../store/state';
import type { StepModel } from '../importers/stepModel';
import { Viewer } from '../viewer/viewer';
import {
  AXIS_NAMES,
  BOX_TURNS,
  DEFAULT_KERF,
  NEED_MAX,
  mostPartsTurn,
  piecesFor,
  stockYield,
  type CutStep,
  type StockYield,
  STOCK_MAX,
  bestTurn,
  defaultPlan,
  fitStock,
  parseSize,
  partShape,
  partSize,
  roundUpStock,
  turnCount,
  type PartShape,
  type StockPlan,
  type StockShape,
} from '../stock/stock';
import { formatInt, formatLength } from './format';

const MM_PER_IN = 25.4;
const RECENT_KEY = 'pp.stock.recent';
const RECENT_MAX = 6;

/** A number in the shown unit, without trailing zeros: 62, 2.5, 0.0625. */
function plainNumber(mm: number, inches: boolean): string {
  const v = inches ? mm / MM_PER_IN : mm;
  return String(Number(v.toFixed(inches ? 4 : 3)));
}

function sizeText(shape: StockShape, size: number[], u: Units): string {
  const n = size.map((s) => plainNumber(s, u.display === 'in'));
  return shape === 'box' ? `${n.join(' × ')} ${u.display}` : `Ø ${n[0]} × ${n[1]} ${u.display}`;
}

function volumeText(mm3: number, u: Units): string {
  if (u.display === 'in') return `${(mm3 / MM_PER_IN ** 3).toFixed(Math.max(2, Math.min(u.decimals, 4)))} in³`;
  return `${formatInt(mm3)} mm³`;
}

type Recent = { shape: StockShape; size: number[] };

function readRecent(): Recent[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((r) => (r?.shape === 'box' || r?.shape === 'round') && Array.isArray(r.size) && r.size.length === (r.shape === 'box' ? 3 : 2) && r.size.every((x: unknown) => typeof x === 'number' && x > 0)).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function remember(r: Recent): Recent[] {
  const same = (a: Recent) => a.shape === r.shape && a.size.every((x, i) => Math.abs(x - r.size[i]) < 1e-6);
  const list = [r, ...readRecent().filter((a) => !same(a))].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    // Private windows may refuse storage; the list just isn't kept.
  }
  return list;
}

export function StockPane() {
  const modelId = useStore(shownModelId);
  const rev = useStore((s) => s.modelRev);
  const [view, setView] = useState<StockViewMode>(lastView);
  const units = useStore((s) => s.sessionUnits);
  const saved = useStore((s) => s.manifest.stock);
  const model = modelId ? modelContent.get<StepModel>(modelId) : undefined;
  const part = useMemo(() => (model ? partShape(model) : null), [model, rev]);
  const inches = units.display === 'in';
  // No plan saved yet: the leanest block, until the first change saves one.
  const plan = saved ?? (part ? defaultPlan(part, inches) : null);
  if (!model || !part || !plan) {
    return (
      <div class="stock-pane" data-testid="stock-pane">
        <div class="sheet-placeholder">The 3D model is still opening.</div>
      </div>
    );
  }
  return (
    <div class="stock-pane" data-testid="stock-pane">
      <StockForm part={part} plan={plan} units={units} view={view} onView={(v) => setView((lastView = v))} />
      <StockView model={model} part={part} plan={plan} rev={rev} view={view} />
    </div>
  );
}

/** Fit: one part in the stock. How many: parts from one piece (step 2). Kept while the page is open. */
type StockViewMode = 'fit' | 'yield';
let lastView: StockViewMode = 'fit';

const setPlan = (p: StockPlan) => store.dispatch({ type: 'manifest/stock', stock: p });

function StockForm({ part, plan, units, view, onView }: { part: PartShape; plan: StockPlan; units: Units; view: StockViewMode; onView: (v: StockViewMode) => void }) {
  const inches = units.display === 'in';
  const fit = fitStock(part, plan);
  const [recent, setRecent] = useState<Recent[]>(readRecent);
  const len = (mm: number) => formatLength(mm, units);
  const names = plan.shape === 'box' ? ['Length', 'Width', 'Thickness'] : ['Diameter', 'Length'];
  const keep = () => setRecent(remember({ shape: plan.shape, size: plan.size }));

  const changeShape = (shape: StockShape) => {
    if (shape === plan.shape) return;
    const d = defaultPlan(part, inches, shape);
    setPlan({ ...d, facing: plan.facing, kerf: plan.kerf, grip: plan.grip, need: plan.need });
  };
  const smallest = fit.smallest.map((s) => roundUpStock(s, inches));
  const isSmallest = smallest.every((s, i) => Math.abs(s - plan.size[i]) < 1e-6);
  const best = bestTurn(part, plan);

  const turnLabel = (t: number) => {
    const ps = partSize(part, plan.shape, t).map((v) => plainNumber(v, inches));
    if (plan.shape === 'round') return `${AXIS_NAMES[t]} along the bar: Ø ${ps[0]} × ${ps[1]}`;
    const [a, , c] = BOX_TURNS[t];
    return `${ps.join(' × ')} (${AXIS_NAMES[a]} lengthwise, ${AXIS_NAMES[c]} up)`;
  };

  // The tightest direction, for the status line.
  const worst = fit.room.reduce((w, r, i) => (r < fit.room[w] ? i : w), 0);
  const dirName = (i: number) => (plan.shape === 'round' && i === 0 ? 'the diameter' : names[i].toLowerCase());
  const status = !fit.fits
    ? { cls: 'bad', text: `Doesn't fit: ${dirName(worst)} is ${len(-fit.room[worst] * 2)} short.` }
    : !fit.faces
      ? { cls: 'warn', text: `Fits, but ${dirName(worst)} leaves ${len(fit.room[worst])} a side, less than the facing allowance.` }
      : { cls: 'ok', text: 'Fits, with room to face every side.' };

  return (
    <div class="stock-form" data-testid="stock-form">
      <div class="stock-shapes" role="radiogroup" aria-label="Stock shape">
        {(['box', 'round'] as const).map((s) => (
          <button type="button" key={s} role="radio" aria-checked={plan.shape === s} class={`btn${plan.shape === s ? ' on' : ''}`} onClick={() => changeShape(s)} data-testid={`stock-shape-${s}`}>
            {s === 'box' ? 'Plate or block' : 'Round bar'}
          </button>
        ))}
      </div>

      {/* A size joins "Sizes you've used" when you leave the boxes, so a half-typed one never does. */}
      <div class="stock-sizes" onFocusOut={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && keep()}>
        {names.map((n, i) => (
          <SizeInput
            key={`${plan.shape}-${i}`}
            label={n}
            mm={plan.size[i]}
            units={units}
            onMm={(v) => setPlan({ ...plan, size: plan.size.map((x, j) => (j === i ? v : x)) })}
            testid={`stock-size-${i}`}
          />
        ))}
        <SizeInput label="Facing a side" mm={plan.facing} units={units} zeroOk onMm={(v) => setPlan({ ...plan, facing: v })} testid="stock-facing" />
      </div>

      <label class="stock-turn">
        How the part sits
        <select value={plan.turn} onChange={(e) => setPlan({ ...plan, turn: Number(e.currentTarget.value) })} data-testid="stock-turn">
          {Array.from({ length: turnCount(plan.shape) }, (_, t) => (
            <option key={t} value={t}>
              {turnLabel(t)}
            </option>
          ))}
        </select>
      </label>
      <div class="stock-views" role="tablist" aria-label="Stock">
        {(['fit', 'yield'] as const).map((v) => (
          <button type="button" key={v} role="tab" aria-selected={view === v} class={`stock-view-tab${view === v ? ' on' : ''}`} onClick={() => onView(v)} data-testid={`stock-view-${v}`}>
            {v === 'fit' ? 'Fit' : 'How many'}
          </button>
        ))}
      </div>

      {view === 'fit' && (
        <>
        <div class="stock-actions">
          <button type="button" class="btn" disabled={best === plan.turn} onClick={() => setPlan({ ...plan, turn: best })} data-testid="stock-best" title="Turn the part to leave the most room on its tightest side">
            Best fit
          </button>
          <button
            type="button"
            class="btn"
            disabled={isSmallest}
            onClick={() => {
              setPlan({ ...plan, size: smallest });
              setRecent(remember({ shape: plan.shape, size: smallest }));
            }}
            data-testid="stock-smallest-use"
            title={`The smallest stock that holds the part this way round with the facing allowance, rounded up to ${inches ? '1/16 in' : '1 mm'}`}
          >
            Use smallest size
          </button>
        </div>

        <p class={`stock-status ${status.cls}`} role="status" data-testid="stock-status">
          {status.text}
        </p>

        <table class="stock-table" data-testid="stock-table">
          <thead>
            <tr>
              <th />
              <th>Part</th>
              <th>Stock</th>
              <th>Room a side</th>
            </tr>
          </thead>
          <tbody>
            {names.map((n, i) => (
              <tr key={n} class={fit.room[i] < -1e-6 ? 'bad' : fit.room[i] < plan.facing - 1e-6 ? 'warn' : ''}>
                <th>{n}</th>
                <td>{len(fit.part[i])}</td>
                <td>{len(plan.size[i])}</td>
                <td data-testid={`stock-room-${i}`}>{len(fit.room[i])}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <dl class="stock-numbers">
          <dt>Smallest stock</dt>
          <dd data-testid="stock-smallest">{sizeText(plan.shape, fit.smallest, units)}</dd>
          <dt>Part volume</dt>
          <dd data-testid="stock-part-volume">{volumeText(fit.partVolume, units)}</dd>
          <dt>Stock volume</dt>
          <dd data-testid="stock-volume">{volumeText(fit.stockVolume, units)}</dd>
          <dt>Machined away</dt>
          <dd data-testid="stock-removed">
            {volumeText(Math.max(0, fit.removed), units)} ({Math.max(0, fit.removedShare * 100).toFixed(1)}%)
          </dd>
        </dl>
        </>
      )}
      {view === 'yield' && <YieldSection part={part} plan={plan} units={units} recent={recent} onRecent={setRecent} />}

      {/* Last, so a new size joining the list never moves a control under the pointer. */}
      {/* How many lists them in its own table, with what each gives. */}
      {recent.length > 0 && view === 'fit' && (
        <div class="stock-recent" data-testid="stock-recent">
          <span class="stock-recent-label">Sizes you've used</span>
          {recent.map((r) => (
            <button
              type="button"
              class="chip"
              key={sizeText(r.shape, r.size, units)}
              onClick={() => setPlan({ ...plan, shape: r.shape, size: r.size.slice(), turn: r.shape === plan.shape ? plan.turn : 0 })}
              data-testid="stock-recent-size"
            >
              {sizeText(r.shape, r.size, units)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** A size typed in the part's units (fractions welcome); the plan changes as soon as it reads as a number. */
function SizeInput({ label, mm, units, onMm, testid, zeroOk }: { label: string; mm: number; units: Units; onMm: (mm: number) => void; testid: string; zeroOk?: boolean }) {
  const inches = units.display === 'in';
  const [text, setText] = useState(() => plainNumber(mm, inches));
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(plainNumber(mm, inches));
  }, [mm, inches]);
  const read = (t: string) => {
    const v = parseSize(t);
    if (v === null) return null;
    const out = inches ? v * MM_PER_IN : v;
    return (zeroOk ? out >= 0 : out > 0) && out <= STOCK_MAX ? out : null;
  };
  const bad = read(text) === null;
  return (
    <label class="stock-size">
      <span>{label}</span>
      <span class="stock-size-box">
        <input
          type="text"
          inputMode="decimal"
          value={text}
          class={bad ? 'invalid' : ''}
          aria-invalid={bad}
          onFocus={() => (focused.current = true)}
          onInput={(e) => {
            const t = e.currentTarget.value;
            setText(t);
            const v = read(t);
            if (v !== null) onMm(v);
          }}
          onBlur={() => {
            focused.current = false;
            setText(plainNumber(mm, inches));
          }}
          data-testid={testid}
        />
        <span class="stock-unit">{units.display}</span>
      </span>
    </label>
  );
}

/** Where each blank goes, in model coordinates: the stock's centre, and each blank's offset from the part's own place. */
interface Layout {
  /** Stock centre. */
  at: [number, number, number];
  /** Each blank's lower corner and size (model axes), and how far the part moves to sit in it. */
  blanks: { min: [number, number, number]; size: [number, number, number]; shift: [number, number, number] }[];
}

/** Model axis of each stock direction: box length, width, thickness; bar diameter (none), length. */
function stockAxes(plan: StockPlan): number[] {
  return plan.shape === 'box' ? [...BOX_TURNS[plan.turn]] : [-1, plan.turn];
}

/**
 * The plan in model space. Fit: the stock centred on the part. How many: the blanks in a grid from
 * the grip end, the part itself in the first one.
 */
function layout(part: PartShape, plan: StockPlan, y: StockYield | null, cap: number): Layout {
  const at = part.center.slice() as [number, number, number];
  if (plan.shape === 'round') {
    const a = plan.turn;
    const [u, w] = a === 0 ? [1, 2] : a === 1 ? [0, 2] : [0, 1];
    at[u] = part.round[a].c[0];
    at[w] = part.round[a].c[1];
  }
  if (!y || y.count === 0) return { at, blanks: [] };
  const k = plan.kerf ?? DEFAULT_KERF;
  const g = plan.grip ?? 0;
  const axes = stockAxes(plan);
  const lengthDir = plan.shape === 'box' ? 0 : 1;
  const off = g > 1e-6 ? g + k : 0;
  // The stock's lower end along each of its directions, so the first blank sits around the part.
  const lo = [0, 0, 0];
  axes.forEach((ax, i) => {
    if (ax < 0) return;
    lo[ax] = at[ax] - y.blank[i] / 2 - (i === lengthDir ? off : 0);
    at[ax] = lo[ax] + plan.size[i] / 2;
  });
  const blanks: Layout['blanks'] = [];
  const g3 = plan.shape === 'box' ? y.grid : [1, y.grid[1], 1];
  const dirs = plan.shape === 'box' ? [0, 1, 2] : [1];
  const n = dirs.map((d) => (plan.shape === 'box' ? g3[d] : y.grid[1]));
  const total = n.reduce((a, b) => a * b, 1);
  for (let idx = 0; idx < Math.min(total, cap); idx++) {
    let r = idx;
    const shift: [number, number, number] = [0, 0, 0];
    const min: [number, number, number] = [0, 0, 0];
    const size: [number, number, number] = [0, 0, 0];
    // The bar's cross-section: the stock's diameter, centred.
    if (plan.shape === 'round') {
      for (let ax = 0; ax < 3; ax++) if (ax !== plan.turn) {
        min[ax] = at[ax] - plan.size[0] / 2;
        size[ax] = plan.size[0];
      }
    }
    dirs.forEach((d, j) => {
      const i = r % n[j];
      r = Math.floor(r / n[j]);
      const ax = axes[d];
      const step = y.blank[d] + k;
      shift[ax] = i * step;
      min[ax] = lo[ax] + (d === lengthDir ? off : 0) + i * step;
      size[ax] = y.blank[d];
    });
    blanks.push({ min, size, shift });
  }
  return { at, blanks };
}

/** Most copies of the part drawn in How many (beyond them, only the blanks' outlines). */
const MAX_COPIES = 400;
const MAX_BLANKS = 3000;

const FITS = 0x3b82f6;
const SHORT = 0xe5484d;

/** The part in its own 3D view, inside the stock drawn see-through (red where the part doesn't fit). In How many, every blank and a copy of the part in each. */
function StockView({ model, part, plan, rev, view }: { model: StepModel; part: PartShape; plan: StockPlan; rev: number; view: StockViewMode }) {
  const host = useRef<HTMLDivElement>(null);
  const [v, setV] = useState<Viewer | null>(null);
  const placed = useRef<string>('');
  useEffect(() => {
    const viewerNow = new Viewer(host.current!);
    viewerNow.showModel(model);
    placed.current = '';
    setV(viewerNow);
    return () => viewerNow.dispose();
  }, [model, rev]);

  const y = view === 'yield' ? stockYield(part, plan) : null;
  const ok = y ? y.count > 0 : fitStock(part, plan).fits;
  const key = `${view}|${plan.shape}|${plan.size.join(',')}|${plan.turn}|${plan.facing}|${plan.kerf}|${plan.grip}`;
  useEffect(() => {
    if (!v) return;
    const g = new Group();
    g.name = 'stock';
    const s = plan.size;
    const { at, blanks } = layout(part, plan, y, MAX_BLANKS);
    let geom: BoxGeometry | CylinderGeometry;
    if (plan.shape === 'box') {
      const dims = [0, 0, 0];
      BOX_TURNS[plan.turn].forEach((axis, i) => (dims[axis] = s[i]));
      geom = new BoxGeometry(dims[0], dims[1], dims[2]);
    } else {
      // A bar along X, Y or Z, centred on the smallest circle around the part seen end on.
      geom = new CylinderGeometry(s[0] / 2, s[0] / 2, s[1], 72, 1);
      if (plan.turn === 0) geom.rotateZ(Math.PI / 2);
      if (plan.turn === 2) geom.rotateX(Math.PI / 2);
    }
    geom.translate(...at);
    const colour = ok ? FITS : SHORT;
    const skin = new Mesh(geom, new MeshBasicMaterial({ color: colour, transparent: true, opacity: blanks.length ? 0.08 : 0.14, depthWrite: false, side: DoubleSide }));
    skin.renderOrder = 2;
    const edges = new LineSegments(new EdgesGeometry(geom, 20), new LineBasicMaterial({ color: colour, transparent: true, opacity: 0.9 }));
    edges.renderOrder = 3;
    g.add(skin, edges);
    if (blanks.length) {
      // Each blank's outline: a box in a block; on a bar, a ring at each end where it's cut.
      const SEG = 48;
      const round = plan.shape === 'round';
      const lines = new Float32Array(blanks.length * (round ? SEG * 12 : 72));
      let o = 0;
      for (const b of blanks) {
        if (round) {
          const a = plan.turn;
          const [u, w] = a === 0 ? [1, 2] : a === 1 ? [0, 2] : [0, 1];
          const r = s[0] / 2;
          for (const end of [b.min[a], b.min[a] + b.size[a]])
            for (let i = 0; i < SEG; i++)
              for (const j of [i, i + 1]) {
                const t = (j / SEG) * Math.PI * 2;
                lines[o + a] = end;
                lines[o + u] = at[u] + r * Math.cos(t);
                lines[o + w] = at[w] + r * Math.sin(t);
                o += 3;
              }
          continue;
        }
        const x = [b.min[0], b.min[0] + b.size[0]];
        const yy = [b.min[1], b.min[1] + b.size[1]];
        const z = [b.min[2], b.min[2] + b.size[2]];
        const seg = (p: number[], q: number[]) => {
          lines.set(p, o);
          lines.set(q, o + 3);
          o += 6;
        };
        for (const j of [0, 1]) for (const l of [0, 1]) {
          seg([x[0], yy[j], z[l]], [x[1], yy[j], z[l]]);
          seg([x[j], yy[0], z[l]], [x[j], yy[1], z[l]]);
          seg([x[j], yy[l], z[0]], [x[j], yy[l], z[1]]);
        }
      }
      const bg = new BufferGeometry();
      bg.setAttribute('position', new BufferAttribute(lines, 3));
      const outline = new LineSegments(bg, new LineBasicMaterial({ color: colour, transparent: true, opacity: 0.55 }));
      outline.renderOrder = 3;
      g.add(outline);
      // The part again in every other blank (the first holds the part itself).
      const copies = blanks.slice(1, MAX_COPIES + 1);
      if (copies.length) {
        const pg = new BufferGeometry();
        pg.setAttribute('position', new BufferAttribute(model.positions, 3));
        pg.setAttribute('normal', new BufferAttribute(model.normals, 3));
        pg.setIndex(new BufferAttribute(model.indices, 1));
        const im = new InstancedMesh(pg, new MeshStandardMaterial({ color: 0x9aa7b6, roughness: 0.7, metalness: 0.1 }), copies.length);
        const m = new Matrix4();
        copies.forEach((b, i) => im.setMatrixAt(i, m.makeTranslation(b.shift[0], b.shift[1], b.shift[2])));
        im.instanceMatrix.needsUpdate = true;
        im.computeBoundingSphere();
        g.add(im);
      }
    }
    const off = v.addOverlay(g);
    // Frame the stock and the part when the plan changes shape; not on every colour change.
    if (placed.current !== key) {
      placed.current = key;
      geom.computeBoundingBox();
      const b = geom.boundingBox!;
      const pts: number[] = [];
      for (const x of [b.min.x, b.max.x]) for (const yv of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) pts.push(x, yv, z);
      const { min, max } = model.bbox;
      pts.push(...min, ...max);
      v.fitTight([1, -1, 0.8], pts, 1.15);
    }
    return off;
  }, [v, key, ok]);

  return (
    <div class="stock-view" data-testid="stock-view">
      <div class="stock-canvas" ref={host} />
    </div>
  );
}

/** A count typed as a whole number; empty clears it. */
function NeedInput({ need, onNeed }: { need: number | undefined; onNeed: (n: number | undefined) => void }) {
  const [text, setText] = useState(need ? String(need) : '');
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(need ? String(need) : '');
  }, [need]);
  const bad = text.trim() !== '' && !(/^\d+$/.test(text.trim()) && Number(text) >= 1 && Number(text) <= NEED_MAX);
  return (
    <label class="stock-size stock-need">
      <span>Parts needed</span>
      <input
        type="text"
        inputMode="numeric"
        value={text}
        class={bad ? 'invalid' : ''}
        aria-invalid={bad}
        placeholder="How many?"
        onFocus={() => (focused.current = true)}
        onBlur={() => {
          focused.current = false;
          setText(need ? String(need) : '');
        }}
        onInput={(e) => {
          const t = e.currentTarget.value;
          setText(t);
          if (t.trim() === '') onNeed(undefined);
          else if (/^\d+$/.test(t.trim()) && Number(t) >= 1 && Number(t) <= NEED_MAX) onNeed(Number(t));
        }}
        data-testid="stock-need"
      />
    </label>
  );
}

/** How many parts one piece gives (step 2): the cut and grip, the count, a drawing, the cut list, what's left, pieces for a quantity, and your sizes compared. */
function YieldSection({ part, plan, units, recent, onRecent }: { part: PartShape; plan: StockPlan; units: Units; recent: Recent[]; onRecent: (r: Recent[]) => void }) {
  const inches = units.display === 'in';
  const y = stockYield(part, plan);
  const most = mostPartsTurn(part, plan);
  const box = plan.shape === 'box';
  const dirs = box ? ['length', 'width', 'thickness'] : ['diameter', 'length'];
  const plain = (mm: number) => `${plainNumber(mm, inches)} ${units.display}`;
  const size = (sz: number[]) => sizeText(plan.shape, sz, units);
  const plural = (n: number, one: string, many = `${one}s`) => `${formatInt(n)} ${n === 1 ? one : many}`;
  const need = plan.need;
  const forNeed = need ? piecesFor(need, y.count) : null;

  const step = (c: CutStep) => {
    const what = c.pieces === 1 ? (box ? 'Cut the stock' : 'Cut the bar') : `Cut each of the ${formatInt(c.pieces)} pieces`;
    const word = c.dir === 2 ? 'thick' : c.dir === 1 && box ? 'wide' : 'long';
    // One blank from each piece: the cut only trims it to size.
    const how = c.each === 1 ? `to ${plain(c.at)} ${word}` : `across its ${dirs[c.dir]} into ${plural(c.each, 'blank')} ${plain(c.at)} ${word}`;
    return `${what} ${how}: ${size(c.result)} (${plural(c.cuts, 'cut')}).`;
  };

  const compared = recent
    .map((r) => {
      const base: StockPlan = { ...plan, shape: r.shape, size: r.size.slice(), turn: r.shape === plan.shape ? plan.turn : 0 };
      const turn = mostPartsTurn(part, base);
      const yy = stockYield(part, { ...base, turn });
      return { r, plan: { ...base, turn }, y: yy };
    })
    .sort((a, b) => b.y.count - a.y.count || b.y.used - a.y.used);
  const same = (r: Recent) => r.shape === plan.shape && r.size.every((x, i) => Math.abs(x - plan.size[i]) < 1e-6);

  return (
    <>
      <div class="stock-sizes">
        <SizeInput label="Cut between parts" mm={plan.kerf ?? DEFAULT_KERF} units={units} zeroOk onMm={(v) => setPlan({ ...plan, kerf: v })} testid="stock-kerf" />
        <SizeInput label={box ? 'Grip at one end' : 'Grip in the chuck'} mm={plan.grip ?? 0} units={units} zeroOk onMm={(v) => setPlan({ ...plan, grip: v })} testid="stock-grip" />
      </div>
      <div class="stock-actions">
        <button type="button" class="btn" disabled={most === plan.turn} onClick={() => setPlan({ ...plan, turn: most })} data-testid="stock-most" title="Turn the part to get the most parts from one piece">
          Most parts
        </button>
      </div>

      <div class={`stock-yield${y.count ? '' : ' bad'}`} role="status" data-testid="stock-yield">
        <div class="stock-yield-count">
          <strong data-testid="stock-count">{formatInt(y.count)}</strong> {y.count === 1 ? 'part' : 'parts'} from one piece
        </div>
        {y.count > 0 ? (
          <div class="stock-yield-detail" data-testid="stock-grid">
            {box ? `${y.grid.join(' × ')} (length × width × thickness)` : 'in a row along the bar'} · material used {(y.used * 100).toFixed(1)}%
          </div>
        ) : (
          <div class="stock-yield-detail">
            {!box && plan.size[0] < partSize(part, 'round', plan.turn)[0] - 1e-6
              ? "The bar is thinner than the part. Use Fit to see by how much."
              : `One blank, ${size(y.blank)} with the facing${plan.grip ? ' and the grip' : ''}, doesn't fit this stock.`}
          </div>
        )}
      </div>

      {y.count > 0 && <YieldDrawing part={part} plan={plan} y={y} />}

      {y.count > 0 && (
        <section class="stock-block">
          <h3>Cut list</h3>
          {y.steps.length ? (
            <ol class="stock-cuts" data-testid="stock-cuts">
              {y.steps.map((c, i) => (
                <li key={i}>{step(c)}</li>
              ))}
            </ol>
          ) : (
            <p class="stock-note" data-testid="stock-cuts">No cuts: the piece is one blank.</p>
          )}
          <p class="stock-note">
            Each blank {size(y.blank)}, the part plus {plain(plan.facing)} to face a side. {plural(y.cuts, 'cut')} in all.
          </p>
          {y.leftovers.length > 0 && (
            <>
              <h3>Left over</h3>
              <ul class="stock-left" data-testid="stock-left">
                {y.leftovers.map((l, i) => (
                  <li key={i}>
                    {l.count > 1 ? `${formatInt(l.count)} × ` : ''}
                    {size(l.size)}
                    {l.grip ? ', with the grip' : ''}
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      <section class="stock-block">
        <NeedInput need={need} onNeed={(n) => setPlan({ ...plan, need: n })} />
        {need && (
          <p class="stock-note" data-testid="stock-pieces">
            {forNeed
              ? `${plural(need, 'part')}: ${plural(forNeed.pieces, 'piece')} of ${size(plan.size)}${forNeed.spare ? `, ${formatInt(forNeed.spare)} spare` : ''}${!box && forNeed.pieces > 1 ? `, ${plain(forNeed.pieces * plan.size[1])} of bar in all` : ''}.`
              : 'This stock gives no parts.'}
          </p>
        )}
      </section>

      {compared.length > 0 && (
        <section class="stock-block">
          <h3>Sizes you've used</h3>
          <table class="stock-table stock-compare" data-testid="stock-compare">
            <thead>
              <tr>
                <th>Stock</th>
                <th>Parts</th>
                <th>Used</th>
                {need ? <th>Pieces</th> : null}
              </tr>
            </thead>
            <tbody>
              {compared.map((c) => {
                const pcs = need ? piecesFor(need, c.y.count) : null;
                return (
                  <tr key={sizeText(c.r.shape, c.r.size, units)} class={same(c.r) ? 'current' : ''}>
                    <th>
                      <button
                        type="button"
                        class="link-btn"
                        onClick={() => {
                          setPlan(c.plan);
                          onRecent(remember(c.r));
                        }}
                        data-testid="stock-compare-use"
                        title="Use this stock"
                      >
                        {sizeText(c.r.shape, c.r.size, units)}
                      </button>
                    </th>
                    <td>{formatInt(c.y.count)}</td>
                    <td>{c.y.count ? `${(c.y.used * 100).toFixed(0)}%` : '–'}</td>
                    {need ? <td>{pcs ? formatInt(pcs.pieces) : '–'}</td> : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}

/** The layout seen from above (a block: length across, width down; a bar: from the side), each blank numbered. */
function YieldDrawing({ part, plan, y }: { part: PartShape; plan: StockPlan; y: StockYield }) {
  const box = plan.shape === 'box';
  const k = plan.kerf ?? DEFAULT_KERF;
  const g = plan.grip ?? 0;
  const off = g > 1e-6 ? g + k : 0;
  const W = plan.size[box ? 0 : 1];
  const H = box ? plan.size[1] : plan.size[0];
  const bw = y.blank[box ? 0 : 1];
  const bh = box ? y.blank[1] : plan.size[0];
  const ps = partSize(part, plan.shape, plan.turn);
  const pw = ps[box ? 0 : 1];
  const ph = box ? ps[1] : ps[0];
  const cols = box ? y.grid[0] : y.grid[1];
  const rows = box ? y.grid[1] : 1;
  const many = cols * rows > 400;
  const pad = Math.max(W, H) * 0.02;
  const font = Math.min(bw, bh) * 0.38;
  const cells: preact.JSX.Element[] = [];
  for (let r = 0; r < rows && cells.length < 2000; r++)
    for (let c = 0; c < cols && cells.length < 2000; c++) {
      const x = off + c * (bw + k);
      const yy = box ? r * (bh + k) : 0;
      cells.push(
        <g key={`${r}-${c}`}>
          <rect class="yd-blank" x={x} y={yy} width={bw} height={bh} />
          <rect class="yd-part" x={x + (bw - pw) / 2} y={yy + (bh - ph) / 2} width={pw} height={ph} />
          {!many && (
            <text class="yd-num" x={x + bw / 2} y={yy + bh / 2} font-size={font} text-anchor="middle" dominant-baseline="central">
              {r * cols + c + 1}
            </text>
          )}
        </g>,
      );
    }
  return (
    <figure class="stock-drawing" data-testid="stock-drawing">
      <svg viewBox={`${-pad} ${-pad} ${W + 2 * pad} ${H + 2 * pad}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label={`Layout of ${y.count} blanks`}>
        <rect class="yd-stock" x={0} y={0} width={W} height={H} rx={box ? 0 : Math.min(H / 2, W / 20)} />
        {g > 1e-6 && <rect class="yd-grip" x={0} y={0} width={Math.min(g, W)} height={H} />}
        {cells}
      </svg>
      <figcaption>
        {box ? 'From above: length across, width down' : 'From the side: the bar’s length across'}
        {g > 1e-6 ? ', grip shaded' : ''}
        {box && y.grid[2] > 1 ? `. ${y.grid[2]} layers through the thickness; the top one is numbered.` : '.'}
      </figcaption>
    </figure>
  );
}
