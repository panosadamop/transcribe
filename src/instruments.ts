// Instrument and tuning definitions.
// Tunings are listed from the TOP tab line (string 1, usually the highest course)
// to the BOTTOM tab line, as note names with octave (scientific pitch, C4 = middle C).

export type InstrumentId = 'guitar' | 'oud' | 'saz' | 'bouzouki';

export interface Tuning {
  id: string;
  label: string;
  strings: string[];
}

export interface Instrument {
  id: InstrumentId;
  label: string;
  maxFret: number;
  /** General MIDI program (0-based) used for playback and in exported files. */
  midiProgram: number;
  /** Default: transcribe the melody only (one note at a time). */
  melodyByDefault: boolean;
  maxPolyphony: number;
  tunings: Tuning[];
  note?: string;
}

export const INSTRUMENTS: Record<InstrumentId, Instrument> = {
  guitar: {
    id: 'guitar',
    label: 'Guitar',
    maxFret: 20,
    midiProgram: 24,
    melodyByDefault: false,
    maxPolyphony: 6,
    tunings: [
      { id: 'std', label: 'Standard (E A D G B E)', strings: ['E4', 'B3', 'G3', 'D3', 'A2', 'E2'] },
      { id: 'dropd', label: 'Drop D (D A D G B E)', strings: ['E4', 'B3', 'G3', 'D3', 'A2', 'D2'] },
      { id: 'dadgad', label: 'DADGAD', strings: ['D4', 'A3', 'G3', 'D3', 'A2', 'D2'] },
      { id: 'halfdown', label: 'Half step down (Eb)', strings: ['Eb4', 'Bb3', 'Gb3', 'Db3', 'Ab2', 'Eb2'] },
      { id: 'openg', label: 'Open G (D G D G B D)', strings: ['D4', 'B3', 'G3', 'D3', 'G2', 'D2'] },
    ],
  },
  bouzouki: {
    id: 'bouzouki',
    label: 'Bouzouki',
    maxFret: 24,
    midiProgram: 25,
    melodyByDefault: true,
    maxPolyphony: 4,
    tunings: [
      { id: 'tetra', label: 'Greek tetrachordo (C F A D)', strings: ['D4', 'A3', 'F3', 'C3'] },
      { id: 'tri', label: 'Greek trichordo (D A D)', strings: ['D4', 'A3', 'D3'] },
      { id: 'irish', label: 'Irish (G D A D)', strings: ['D4', 'A3', 'D3', 'G2'] },
    ],
    note: 'Paired courses are written at the pitch of the main (lower) string.',
  },
  oud: {
    id: 'oud',
    label: 'Oud',
    maxFret: 12,
    midiProgram: 24,
    melodyByDefault: true,
    maxPolyphony: 3,
    tunings: [
      { id: 'arabic', label: 'Arabic (C F A D G C)', strings: ['C4', 'G3', 'D3', 'A2', 'F2', 'C2'] },
      { id: 'turkish', label: 'Turkish (E A B E A D)', strings: ['D4', 'A3', 'E3', 'B2', 'A2', 'E2'] },
    ],
    note: 'The oud is fretless: tab numbers are semitone positions from the open course.',
  },
  saz: {
    id: 'saz',
    label: 'Saz / Bağlama',
    maxFret: 19,
    midiProgram: 104,
    melodyByDefault: true,
    maxPolyphony: 3,
    tunings: [
      { id: 'baglama', label: 'Bağlama düzeni (La-Re-Sol)', strings: ['A3', 'D3', 'G3'] },
      { id: 'bozuk', label: 'Bozuk düzen (La-Sol-Re)', strings: ['A3', 'G3', 'D3'] },
    ],
    note: 'Tab lines are courses alt (top) → orta → üst. Numbers are semitone positions; microtonal perdeler are rounded to the nearest semitone.',
  },
};

const STEP_TO_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** Parse a note name like "E2", "Bb3", "F#4" into a MIDI number. Returns null if invalid. */
export function noteNameToMidi(name: string): number | null {
  const m = /^\s*([A-Ga-g])([#b♯♭]{0,2})(-?\d)\s*$/.exec(name);
  if (!m) return null;
  let pc = STEP_TO_PC[m[1].toUpperCase()];
  for (const ch of m[2]) pc += ch === '#' || ch === '♯' ? 1 : -1;
  return (parseInt(m[3], 10) + 1) * 12 + pc;
}

const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export function midiToNoteName(midi: number): string {
  return SHARP_NAMES[midi % 12] + (Math.floor(midi / 12) - 1);
}

/** Parse a user-edited tuning string (top line first, space/comma separated). */
export function parseTuning(text: string): number[] | null {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  if (parts.length < 1 || parts.length > 8) return null;
  const out: number[] = [];
  for (const p of parts) {
    const v = noteNameToMidi(p);
    if (v === null) return null;
    out.push(v);
  }
  return out;
}
