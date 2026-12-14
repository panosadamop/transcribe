// Polyphonic note detection with Spotify's Basic Pitch model (runs in the browser via TensorFlow.js).
import {
  BasicPitch,
  addPitchBendsToNoteEvents,
  noteFramesToTime,
  outputToNotesPoly,
} from '@spotify/basic-pitch';

export interface RawNote {
  start: number; // seconds
  end: number; // seconds
  pitch: number; // MIDI
  amplitude: number; // 0..1
  /** Mean pitch bend in semitones (Basic Pitch bins are 1/3 semitone). */
  bend: number;
}

export interface ModelOutput {
  frames: number[][];
  onsets: number[][];
  contours: number[][];
}

export interface DetectOptions {
  onsetThreshold: number; // 0..1
  frameThreshold: number; // 0..1
  minNoteMs: number;
  minMidi: number;
  maxMidi: number;
}

let model: BasicPitch | null = null;

function getModel(): BasicPitch {
  if (!model) model = new BasicPitch(new URL('model/model.json', document.baseURI).href);
  return model;
}

/** Run the neural network once. The result can be re-thresholded cheaply with detectNotes(). */
export async function runModel(samples: Float32Array, onProgress: (p: number) => void): Promise<ModelOutput> {
  const frames: number[][] = [];
  const onsets: number[][] = [];
  const contours: number[][] = [];
  await getModel().evaluateModel(
    samples,
    (f, o, c) => {
      frames.push(...f);
      onsets.push(...o);
      contours.push(...c);
    },
    (p) => onProgress(p),
  );
  return { frames, onsets, contours };
}

const FRAMES_PER_SECOND = 22050 / 256;
const midiToHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

export function detectNotes(out: ModelOutput, opt: DetectOptions): RawNote[] {
  const minFrames = Math.max(1, Math.round((opt.minNoteMs / 1000) * FRAMES_PER_SECOND));
  const events = outputToNotesPoly(
    out.frames,
    out.onsets,
    opt.onsetThreshold,
    opt.frameThreshold,
    minFrames,
    true,
    midiToHz(opt.maxMidi + 0.5),
    midiToHz(opt.minMidi - 0.5),
    true,
  );
  const timed = noteFramesToTime(addPitchBendsToNoteEvents(out.contours, events));
  const timed2 = timed
    .map((n) => {
      const bends = n.pitchBends ?? [];
      const bend = bends.length ? bends.reduce((a, b) => a + b, 0) / bends.length / 3 : 0;
      return {
        start: n.startTimeSeconds,
        end: n.startTimeSeconds + n.durationSeconds,
        pitch: n.pitchMidi,
        amplitude: n.amplitude,
        bend,
      };
    })
    .sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return suppressHarmonics(timed2);
}

/** Apply the length and range settings to notes that came from an AI provider. */
export function filterNotes(notes: RawNote[], opt: DetectOptions): RawNote[] {
  const minDur = opt.minNoteMs / 1000;
  return notes.filter((n) => n.end - n.start >= minDur && n.pitch >= opt.minMidi && n.pitch <= opt.maxMidi);
}

/**
 * Plucked strings have strong overtones that the model sometimes reports as extra notes.
 * Drop a note when a clearly louder note an octave, twelfth or two octaves below starts with it.
 */
function suppressHarmonics(notes: RawNote[]): RawNote[] {
  return notes.filter((n) =>
    !notes.some((f) =>
      f !== n &&
      (n.pitch - f.pitch === 12 || n.pitch - f.pitch === 19 || n.pitch - f.pitch === 24) &&
      Math.abs(f.start - n.start) < 0.06 &&
      f.amplitude > n.amplitude * 1.15 &&
      f.end >= n.end - 0.1,
    ),
  );
}
