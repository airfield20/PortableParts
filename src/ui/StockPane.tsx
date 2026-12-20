/**
 * The Stock tab (owner, 2026-12-20; step 1 of stock planning): choose a plate or block, or a round
 * bar, see the part inside it (the stock drawn see-through), turn the part to sit the best way, and
 * read whether it fits, the room on every side, and how much material comes off. Sizes are typed in
 * the part's units; the plan is saved with the part (`manifest.stock`).
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { BoxGeometry, CylinderGeometry, DoubleSide, EdgesGeometry, Group, LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial } from 'three';
import { store, useStore } from '../store/store';
import { modelContent } from '../store/content';
import { shownModelId, type Units } from '../store/state';
import type { StepModel } from '../importers/stepModel';
import { Viewer } from '../viewer/viewer';
import {
  AXIS_NAMES,
  BOX_TURNS,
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
      <StockForm part={part} plan={plan} units={units} />
      <StockView model={model} part={part} plan={plan} rev={rev} />
    </div>
  );
}

const setPlan = (p: StockPlan) => store.dispatch({ type: 'manifest/stock', stock: p });

function StockForm({ part, plan, units }: { part: PartShape; plan: StockPlan; units: Units }) {
  const inches = units.display === 'in';
  const fit = fitStock(part, plan);
  const [recent, setRecent] = useState<Recent[]>(readRecent);
  const len = (mm: number) => formatLength(mm, units);
  const names = plan.shape === 'box' ? ['Length', 'Width', 'Thickness'] : ['Diameter', 'Length'];
  const keep = () => setRecent(remember({ shape: plan.shape, size: plan.size }));

  const changeShape = (shape: StockShape) => {
    if (shape === plan.shape) return;
    const d = defaultPlan(part, inches, shape);
    setPlan({ ...d, facing: plan.facing });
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

      <div class="stock-sizes">
        {names.map((n, i) => (
          <SizeInput
            key={`${plan.shape}-${i}`}
            label={n}
            mm={plan.size[i]}
            units={units}
            onMm={(v) => setPlan({ ...plan, size: plan.size.map((x, j) => (j === i ? v : x)) })}
            onCommit={keep}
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

      {/* Last, so a new size joining the list never moves a control under the pointer. */}
      {recent.length > 0 && (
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
function SizeInput({ label, mm, units, onMm, onCommit, testid, zeroOk }: { label: string; mm: number; units: Units; onMm: (mm: number) => void; onCommit?: () => void; testid: string; zeroOk?: boolean }) {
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
          onChange={() => onCommit?.()}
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

const FITS = 0x3b82f6;
const SHORT = 0xe5484d;

/** The part in its own 3D view, inside the stock drawn see-through (red where the part doesn't fit). */
function StockView({ model, part, plan, rev }: { model: StepModel; part: PartShape; plan: StockPlan; rev: number }) {
  const host = useRef<HTMLDivElement>(null);
  const [v, setV] = useState<Viewer | null>(null);
  const placed = useRef<string>('');
  useEffect(() => {
    const viewerNow = new Viewer(host.current!);
    viewerNow.showModel(model);
    placed.current = '';
    setV(viewerNow);
    return () => {
      viewerNow.dispose();
    };
  }, [model, rev]);

  const fits = fitStock(part, plan).fits;
  const key = `${plan.shape}|${plan.size.join(',')}|${plan.turn}`;
  useEffect(() => {
    if (!v) return;
    const g = new Group();
    g.name = 'stock';
    const s = plan.size;
    let geom: BoxGeometry | CylinderGeometry;
    const at = part.center.slice() as [number, number, number];
    if (plan.shape === 'box') {
      const dims = [0, 0, 0];
      BOX_TURNS[plan.turn].forEach((axis, i) => (dims[axis] = s[i]));
      geom = new BoxGeometry(dims[0], dims[1], dims[2]);
    } else {
      // A bar along X, Y or Z, centred on the smallest circle around the part seen end on.
      const a = plan.turn;
      const [u, w] = a === 0 ? [1, 2] : a === 1 ? [0, 2] : [0, 1];
      at[u] = part.round[a].c[0];
      at[w] = part.round[a].c[1];
      geom = new CylinderGeometry(s[0] / 2, s[0] / 2, s[1], 72, 1);
      if (a === 0) geom.rotateZ(Math.PI / 2);
      if (a === 2) geom.rotateX(Math.PI / 2);
    }
    const colour = fits ? FITS : SHORT;
    const skin = new Mesh(geom, new MeshBasicMaterial({ color: colour, transparent: true, opacity: 0.14, depthWrite: false, side: DoubleSide }));
    skin.renderOrder = 2;
    const edges = new LineSegments(new EdgesGeometry(geom, 20), new LineBasicMaterial({ color: colour, transparent: true, opacity: 0.9 }));
    edges.renderOrder = 3;
    g.add(skin, edges);
    g.position.set(...at);
    const off = v.addOverlay(g);
    // Frame the stock and the part when the stock or the way the part sits changes; not on every colour change.
    if (placed.current !== key) {
      placed.current = key;
      geom.computeBoundingBox();
      const b = geom.boundingBox!;
      const pts: number[] = [];
      for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) pts.push(x + at[0], y + at[1], z + at[2]);
      const { min, max } = model.bbox;
      pts.push(...min, ...max);
      v.fitTight([1, -1, 0.8], pts, 1.15);
    }
    return off;
  }, [v, key, fits]);

  return (
    <div class="stock-view" data-testid="stock-view">
      <div class="stock-canvas" ref={host} />
    </div>
  );
}
