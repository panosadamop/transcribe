// Tempo, key, quantisation, string/fret assignment and measure layout.
import type { RawNote } from './transcribe';

/** Ticks per quarter note (32nd-note resolution). */
export const DIV = 8;

// ------------------------------------------------------------------ tempo

export interface TempoInfo {
  bpm: number;
  /** Time (s) of the first downbeat, may be slightly before the first note. */
  origin: number;
}

function onsetEnvelope(notes: RawNote[], rate: number): Float32Array {
  const last = notes.reduce((m, n) => Math.max(m, n.start), 0);
  const env = new Float32Array(Math.ceil((last + 2) * rate));
  for (const n of notes) {
    const i = Math.round(n.start * rate);
    const w = 0.3 + n.amplitude;
    for (let d = -2; d <= 2; d++) {
      const j = i + d;
      if (j >= 0 && j < env.length) env[j] += w * Math.exp(-(d * d) / 2);
    }
  }
  return env;
}

export function estimateTempo(notes: RawNote[], forcedBpm?: number): TempoInfo {
  if (notes.length < 2) return { bpm: forcedBpm || 100, origin: notes[0]?.start ?? 0 };
  const rate = 200;
  const env = onsetEnvelope(notes, rate);
  const ac = (lag: number) => {
    let s = 0;
    for (let i = 0; i + lag < env.length; i++) s += env[i] * env[i + lag];
    return s / (env.length - lag);
  };
  let bpm = forcedBpm || 0;
  if (!bpm) {
    let best = -1;
    for (let b = 50; b <= 200; b += 0.5) {
      const lag = (60 / b) * rate;
      const l = Math.round(lag);
      const score =
        (ac(l) + 0.5 * ac(Math.round(lag * 2)) + 0.25 * ac(Math.round(lag / 2))) *
        Math.exp(-0.5 * Math.pow(Math.log2(b / 110) / 0.9, 2)); // prefer moderate tempi
      if (score > best) { best = score; bpm = b; }
    }
    bpm = Math.round(bpm);
  }
  // Beat phase: the offset whose beat grid collects the most onset energy.
  const lag = (60 / bpm) * rate;
  let bestPhase = 0;
  let bestSum = -1;
  for (let p = 0; p < Math.round(lag); p++) {
    let s = 0;
    for (let t = p; t < env.length; t += lag) s += env[Math.round(t)] ?? 0;
    if (s > bestSum) { bestSum = s; bestPhase = p; }
  }
  const beat = 60 / bpm;
  let origin = bestPhase / rate;
  const first = notes[0].start;
  while (origin > first + 0.05) origin -= beat;
  while (origin + beat <= first - 0.05) origin += beat;
  return { bpm, origin };
}

// ------------------------------------------------------------------ key

const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const FIFTHS_OF_MAJOR = [0, -5, 2, -3, 4, -1, 6, 1, -4, 3, -2, 5];
const PC_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const PC_NAMES_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

export interface KeyInfo {
  tonic: number; // pitch class
  mode: 'major' | 'minor';
  fifths: number;
  name: string;
}

export function keyFromTonic(tonic: number, mode: 'major' | 'minor'): KeyInfo {
  const fifths = FIFTHS_OF_MAJOR[mode === 'major' ? tonic : (tonic + 3) % 12];
  const names = fifths < 0 ? PC_NAMES_FLAT : PC_NAMES_SHARP;
  return { tonic, mode, fifths, name: `${names[tonic]} ${mode}` };
}

export function estimateKey(notes: RawNote[]): KeyInfo {
  const hist = new Array(12).fill(0);
  for (const n of notes) hist[n.pitch % 12] += (n.end - n.start) * (0.3 + n.amplitude);
  const corr = (profile: number[], tonic: number) => {
    const xs = hist, ys = profile.map((_, i) => profile[(i - tonic + 12) % 12]);
    const mx = xs.reduce((a, b) => a + b) / 12, my = ys.reduce((a, b) => a + b) / 12;
    let num = 0, dx = 0, dy = 0;
    for (let i = 0; i < 12; i++) {
      num += (xs[i] - mx) * (ys[i] - my);
      dx += (xs[i] - mx) ** 2;
      dy += (ys[i] - my) ** 2;
    }
    return dx && dy ? num / Math.sqrt(dx * dy) : 0;
  };
  let best = { r: -2, tonic: 0, mode: 'major' as 'major' | 'minor' };
  for (let t = 0; t < 12; t++) {
    const rM = corr(MAJOR, t), rm = corr(MINOR, t);
    if (rM > best.r) best = { r: rM, tonic: t, mode: 'major' };
    if (rm > best.r) best = { r: rm, tonic: t, mode: 'minor' };
  }
  return keyFromTonic(best.tonic, best.mode);
}

/** Spell a MIDI pitch for the given key. */
export function spell(midi: number, key: KeyInfo): { step: string; alter: number; octave: number } {
  const pc = midi % 12;
  let name: string;
  if (key.mode === 'minor' && pc === (key.tonic + 11) % 12) {
    // raised leading tone of the minor key: always a sharp/natural above the 7th degree
    name = PC_NAMES_SHARP[pc];
  } else {
    name = (key.fifths < 0 ? PC_NAMES_FLAT : PC_NAMES_SHARP)[pc];
  }
  const step = name[0];
  const alter = name.length > 1 ? (name[1] === '#' ? 1 : -1) : 0;
  // octave follows the letter, e.g. Cb4 is MIDI 59
  const octave = Math.floor((midi - alter) / 12) - 1;
  return { step, alter, octave };
}

// ------------------------------------------------------------------ quantise

export interface Slice {
  start: number; // ticks from origin
  dur: number; // ticks
  pitches: number[]; // ascending
  /** After fretting: string index (0 = top tab line) and fret per pitch. */
  frets?: { pitch: number; string: number; fret: number }[];
}

export interface QuantizeOptions {
  bpm: number;
  origin: number;
  gridTicks: number; // 1 = 32nd, 2 = 16th, 4 = 8th
  melodyOnly: boolean;
  maxPolyphony: number;
}

export function quantize(notes: RawNote[], o: QuantizeOptions): Slice[] {
  const secPerTick = 60 / o.bpm / DIV;
  const q = (t: number) => Math.round((t - o.origin) / secPerTick / o.gridTicks) * o.gridTicks;
  type Cand = { pitch: number; end: number; amp: number };
  const groups = new Map<number, Cand[]>();
  for (const n of notes) {
    const s = Math.max(0, q(n.start));
    let e = q(n.end);
    if (e <= s) e = s + o.gridTicks;
    const arr = groups.get(s) ?? [];
    const dup = arr.find((c) => c.pitch === n.pitch);
    if (dup) { dup.end = Math.max(dup.end, e); dup.amp = Math.max(dup.amp, n.amplitude); }
    else arr.push({ pitch: n.pitch, end: e, amp: n.amplitude });
    groups.set(s, arr);
  }
  const starts = [...groups.keys()].sort((a, b) => a - b);
  const slices: Slice[] = [];
  starts.forEach((s, i) => {
    let cands = groups.get(s)!;
    if (o.melodyOnly) {
      // melody line: loudest note, with a slight preference for higher pitches
      const top = cands.reduce((a, b) => (b.amp + b.pitch * 0.004 > a.amp + a.pitch * 0.004 ? b : a));
      cands = [top];
    } else if (cands.length > o.maxPolyphony) {
      cands = [...cands].sort((a, b) => b.amp - a.amp).slice(0, o.maxPolyphony);
    }
    const next = i + 1 < starts.length ? starts[i + 1] : Infinity;
    const maxEnd = Math.max(...cands.map((c) => c.end));
    const dur = Math.max(o.gridTicks, Math.min(next, maxEnd) - s);
    slices.push({ start: s, dur, pitches: cands.map((c) => c.pitch).sort((a, b) => a - b) });
  });
  return slices;
}

// ------------------------------------------------------------------ fretting

export interface FretOptions {
  strings: number[]; // MIDI of open strings, top tab line first
  maxFret: number;
  foldOctaves: boolean;
}

type Fingering = { pitch: number; string: number; fret: number }[];

function fingerings(pitches: number[], strings: number[], maxFret: number): Fingering[] {
  const desc = [...pitches].sort((a, b) => b - a);
  const out: Fingering[] = [];
  const used = new Array(strings.length).fill(false);
  const cur: Fingering = [];
  const dfs = (i: number) => {
    if (out.length >= 400) return;
    if (i === desc.length) { out.push([...cur]); return; }
    for (let s = 0; s < strings.length; s++) {
      if (used[s]) continue;
      const fret = desc[i] - strings[s];
      if (fret < 0 || fret > maxFret) continue;
      used[s] = true; cur.push({ pitch: desc[i], string: s, fret });
      dfs(i + 1);
      used[s] = false; cur.pop();
    }
  };
  dfs(0);
  return out;
}

function staticCost(f: Fingering): number {
  const fretted = f.filter((x) => x.fret > 0).map((x) => x.fret);
  let c = 0;
  if (fretted.length) {
    const span = Math.max(...fretted) - Math.min(...fretted);
    if (span > 3) c += (span - 3) * 6;
    c += (fretted.reduce((a, b) => a + b) / fretted.length) * 0.12;
  }
  return c;
}

function center(f: Fingering): number | null {
  const fretted = f.filter((x) => x.fret > 0).map((x) => x.fret);
  return fretted.length ? fretted.reduce((a, b) => a + b) / fretted.length : null;
}

export function assignFrets(slices: Slice[], o: FretOptions): { slices: Slice[]; dropped: number; folded: number } {
  const lowest = Math.min(...o.strings);
  const highest = Math.max(...o.strings) + o.maxFret;
  let dropped = 0, folded = 0;
  const candSets: Fingering[][] = [];
  const kept: Slice[] = [];
  for (const sl of slices) {
    let ps = sl.pitches.map((p) => {
      if (!o.foldOctaves) return p;
      let q = p;
      while (q < lowest) q += 12;
      while (q > highest) q -= 12;
      if (q !== p) folded++;
      return q;
    });
    const before = ps.length;
    ps = [...new Set(ps.filter((p) => p >= lowest && p <= highest))].sort((a, b) => a - b);
    if (ps.length > o.strings.length) ps = ps.slice(ps.length - o.strings.length);
    let cands = ps.length ? fingerings(ps, o.strings, o.maxFret) : [];
    // Drop inner voices until the chord fits on the strings.
    while (ps.length > 1 && cands.length === 0) {
      ps.splice(Math.floor(ps.length / 2) - (ps.length === 2 ? 1 : 0), 1);
      cands = fingerings(ps, o.strings, o.maxFret);
    }
    dropped += before - ps.length;
    if (cands.length === 0) continue; // nothing playable: becomes a rest
    kept.push({ ...sl, pitches: ps });
    candSets.push(cands);
  }
  // Viterbi over the sequence of chords to minimise hand movement.
  const n = candSets.length;
  if (n === 0) return { slices: [], dropped, folded };
  const cost: number[][] = [];
  const back: number[][] = [];
  cost[0] = candSets[0].map(staticCost);
  back[0] = candSets[0].map(() => -1);
  for (let i = 1; i < n; i++) {
    cost[i] = [];
    back[i] = [];
    const gapBeats = (kept[i].start - (kept[i - 1].start + kept[i - 1].dur)) / DIV;
    const moveWeight = gapBeats > 2 ? 0.15 : 0.6; // after a pause the hand may move freely
    candSets[i].forEach((c, j) => {
      const cc = center(c);
      let best = Infinity, arg = 0;
      candSets[i - 1].forEach((p, k) => {
        const pc = center(p);
        const move = cc === null || pc === null ? 0 : Math.abs(cc - pc);
        const v = cost[i - 1][k] + move * moveWeight;
        if (v < best) { best = v; arg = k; }
      });
      cost[i][j] = best + staticCost(c);
      back[i][j] = arg;
    });
  }
  let j = cost[n - 1].indexOf(Math.min(...cost[n - 1]));
  for (let i = n - 1; i >= 0; i--) {
    kept[i].frets = candSets[i][j];
    j = back[i][j];
  }
  return { slices: kept, dropped, folded };
}

// ------------------------------------------------------------------ measures

export interface TimeSig { num: number; den: number }

export interface MNote { pitch: number; string: number; fret: number; tieStart: boolean; tieStop: boolean }

export interface MEvent {
  duration: number; // ticks
  type: string; // MusicXML type
  dots: number;
  notes: MNote[] | null; // null = rest
  wholeMeasureRest?: boolean;
}

export interface Measure { events: MEvent[] }

const VALUES: { ticks: number; type: string; dots: number; base: number }[] = [
  { ticks: 32, type: 'whole', dots: 0, base: 32 },
  { ticks: 24, type: 'half', dots: 1, base: 16 },
  { ticks: 16, type: 'half', dots: 0, base: 16 },
  { ticks: 12, type: 'quarter', dots: 1, base: 8 },
  { ticks: 8, type: 'quarter', dots: 0, base: 8 },
  { ticks: 6, type: 'eighth', dots: 1, base: 4 },
  { ticks: 4, type: 'eighth', dots: 0, base: 4 },
  { ticks: 3, type: '16th', dots: 1, base: 2 },
  { ticks: 2, type: '16th', dots: 0, base: 2 },
  { ticks: 1, type: '32nd', dots: 0, base: 1 },
];

export function measureTicks(ts: TimeSig): number {
  return (ts.num * DIV * 4) / ts.den;
}

/** Split a span inside one measure into readable note values. */
function splitValues(pos: number, len: number, ts: TimeSig, isRest: boolean): typeof VALUES {
  const beat = ts.den === 8 ? DIV / 2 : DIV;
  const mEnd = measureTicks(ts);
  const out: typeof VALUES = [];
  const fits = (v: (typeof VALUES)[number]) => {
    if (v.ticks > len || pos + v.ticks > mEnd) return false;
    if (v.dots) return !isRest && pos % Math.min(v.base * 2, beat) === 0;
    return pos % Math.min(v.base, beat) === 0;
  };
  while (len > 0) {
    const v = VALUES.find(fits) ?? VALUES[VALUES.length - 1];
    out.push(v);
    pos += v.ticks;
    len -= v.ticks;
  }
  return out;
}

export function layoutMeasures(slices: Slice[], ts: TimeSig): Measure[] {
  const mt = measureTicks(ts);
  const end = slices.length ? Math.max(...slices.map((s) => s.start + s.dur)) : mt;
  const count = Math.max(1, Math.ceil(end / mt));
  const measures: Measure[] = Array.from({ length: count }, () => ({ events: [] }));

  // Timeline of (start, dur, slice|null) covering everything without overlaps.
  const spans: { start: number; dur: number; slice: Slice | null }[] = [];
  let t = 0;
  for (const s of slices) {
    if (s.start > t) spans.push({ start: t, dur: s.start - t, slice: null });
    const st = Math.max(s.start, t);
    const d = s.start + s.dur - st;
    if (d > 0) { spans.push({ start: st, dur: d, slice: s }); t = st + d; }
  }
  if (t < count * mt) spans.push({ start: t, dur: count * mt - t, slice: null });

  for (const sp of spans) {
    // cut at barlines, then into note values; every piece of a note is tied to the next
    const pieces: { m: number; pos: number; v: (typeof VALUES)[number] }[] = [];
    let pos = sp.start;
    let remaining = sp.dur;
    while (remaining > 0) {
      const m = Math.floor(pos / mt);
      const inBar = pos - m * mt;
      const len = Math.min(remaining, mt - inBar);
      let p = inBar;
      for (const v of splitValues(inBar, len, ts, !sp.slice)) { pieces.push({ m, pos: p, v }); p += v.ticks; }
      pos += len;
      remaining -= len;
    }
    pieces.forEach((pc, i) => {
      const frets = sp.slice?.frets;
      measures[pc.m].events.push({
        duration: pc.v.ticks,
        type: pc.v.type,
        dots: pc.v.dots,
        notes: frets
          ? frets.map((f) => ({ ...f, tieStop: i > 0, tieStart: i < pieces.length - 1 }))
          : null,
      });
    });
  }
  // Merge rest-only measures into whole-measure rests.
  for (const m of measures) {
    if (m.events.every((e) => e.notes === null)) {
      m.events = [{ duration: mt, type: 'whole', dots: 0, notes: null, wholeMeasureRest: true }];
    }
  }
  // Trim trailing empty measures (keep at least one).
  while (measures.length > 1 && measures[measures.length - 1].events[0].wholeMeasureRest) measures.pop();
  return measures;
}
