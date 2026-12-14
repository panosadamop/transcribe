import { INSTRUMENTS, parseTuning, midiToNoteName, noteNameToMidi, type InstrumentId } from './instruments';
import {
  decodeFile,
  encodeWav,
  floatToAudioBuffer,
  parseYouTubeId,
  prepareForModel,
  startTabCapture,
  type TabCapture,
} from './audio';
import { runModel, detectNotes, filterNotes, type DetectOptions, type ModelOutput, type RawNote } from './transcribe';
import { askProvider, blobToBase64, loadProviders, BUILT_IN, type Mode, type ProviderConfig } from './providers';
import {
  assignFrets,
  estimateKey,
  estimateTempo,
  keyFromTonic,
  layoutMeasures,
  quantize,
  type TimeSig,
} from './music';
import { buildMusicXml } from './musicxml';
import { createViewer, download, type Viewer } from './render';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ------------------------------------------------------------------ state (memory only)

let source: { buffer: AudioBuffer; name: string } | null = null;
let previewUrl: string | null = null;
/** Basic Pitch output for the current audio and trim. Re-thresholded cheaply when settings change. */
let model: { key: string; output: ModelOutput } | null = null;
/** What the last Transcribe produced: Basic Pitch output (re-thresholded live) or an AI note list. */
let current: { kind: 'model' } | { kind: 'ai'; notes: RawNote[]; label: string } | null = null;
let musicXml = '';
let viewer: Viewer | null = null;
let instrument: InstrumentId = 'guitar';
let busy = false;

// ------------------------------------------------------------------ instrument picker

const ICONS: Record<InstrumentId, string> = {
  guitar: `<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M24 34c-6-1-11 3-11 10 0 8 6 13 13 13 6 0 9-4 10-8 1-4 4-5 6-7 3-3 2-8-2-10-3-2-6 0-8 1-2 1-5 2-8 1z"/><circle cx="27" cy="45" r="3.5"/><path d="M33 39 52 9"/><path d="M50 6l6 4-3 4-5-3z"/></svg>`,
  oud: `<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 38c0-10 8-18 18-18s16 6 16 14c0 13-10 22-20 22-8 0-14-7-14-18z"/><circle cx="30" cy="38" r="3"/><circle cx="23" cy="45" r="1.5"/><path d="M40 25l9-11"/><path d="M49 14l7 5"/></svg>`,
  saz: `<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 47c-3-7 2-15 9-17 5-1 8 2 9 6 1 5-2 10-6 13-4 2-10 3-12-2z"/><circle cx="20" cy="40" r="1.6"/><path d="M27 33 56 6"/><path d="M50 12l3 3M46 16l3 3M42 20l3 3"/></svg>`,
  bouzouki: `<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 44c0-8 7-14 14-14 8 0 13 5 13 12 0 8-7 14-14 14-8 0-13-5-13-12z"/><circle cx="23" cy="43" r="3.5"/><path d="M33 35 54 11"/><path d="M52 8l6 5-3 3-5-4z"/></svg>`,
};

function renderInstrumentPicker() {
  const host = $('inst-picker');
  host.innerHTML = '';
  for (const inst of Object.values(INSTRUMENTS)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = `${ICONS[inst.id]}<span>${inst.label}</span>`;
    b.className = inst.id === instrument ? 'active' : '';
    b.onclick = () => selectInstrument(inst.id);
    host.appendChild(b);
  }
}

function selectInstrument(id: InstrumentId) {
  instrument = id;
  const inst = INSTRUMENTS[id];
  renderInstrumentPicker();
  const sel = $<HTMLSelectElement>('tuning');
  sel.innerHTML = inst.tunings.map((t) => `<option value="${t.id}">${t.label}</option>`).join('') + '<option value="custom">Custom…</option>';
  sel.value = inst.tunings[0].id;
  $<HTMLInputElement>('tuning-text').value = inst.tunings[0].strings.join(' ');
  $<HTMLInputElement>('melody').checked = inst.melodyByDefault;
  $('inst-note').textContent = inst.note ?? '';
  scheduleReprocess();
}

$<HTMLSelectElement>('tuning').addEventListener('change', (e) => {
  const v = (e.target as HTMLSelectElement).value;
  const t = INSTRUMENTS[instrument].tunings.find((t) => t.id === v);
  if (t) $<HTMLInputElement>('tuning-text').value = t.strings.join(' ');
  else $<HTMLInputElement>('tuning-text').focus();
  scheduleReprocess();
});
$<HTMLInputElement>('tuning-text').addEventListener('input', () => {
  const input = $<HTMLInputElement>('tuning-text');
  const ok = parseTuning(input.value) !== null;
  input.style.borderColor = ok ? '' : '#c0392b';
  $<HTMLSelectElement>('tuning').value =
    INSTRUMENTS[instrument].tunings.find((t) => t.strings.join(' ') === input.value.trim())?.id ?? 'custom';
  if (ok) scheduleReprocess();
});

// key options
{
  const names = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  const sel = $<HTMLSelectElement>('key');
  for (const mode of ['major', 'minor'] as const) {
    for (let pc = 0; pc < 12; pc++) {
      const o = document.createElement('option');
      o.value = `${pc}:${mode}`;
      o.textContent = `${names[pc]} ${mode}`;
      sel.appendChild(o);
    }
  }
}

// ------------------------------------------------------------------ transcription engine (from providers.json)

let providers: ProviderConfig[] = [BUILT_IN];
/** API keys typed into the page, per provider id. Memory only: gone when the tab closes. */
const apiKeys = new Map<string, string>();
const PRIVACY_LOCAL = 'Runs entirely in your browser. Audio is never uploaded and nothing is saved on your device.';

function selectedProvider(): ProviderConfig {
  return providers.find((p) => p.id === $<HTMLSelectElement>('engine').value) ?? providers[0];
}
function selectedMode(p = selectedProvider()): Mode {
  const v = $<HTMLSelectElement>('engine-mode').value as Mode;
  return p.modes?.includes(v) ? v : p.modes?.[0] ?? 'refine';
}

function renderEngine() {
  const p = selectedProvider();
  const ai = p.type !== 'basic-pitch';
  $('engine-model-wrap').hidden = !ai;
  $('engine-mode-wrap').hidden = !ai;
  $('engine-key-wrap').hidden = !ai || p.requiresKey === false;
  if (ai) {
    const modelSel = $<HTMLSelectElement>('engine-model');
    modelSel.innerHTML = p.models!.map((m) => `<option>${escapeHtml(m)}</option>`).join('');
    const modeSel = $<HTMLSelectElement>('engine-mode');
    for (const o of Array.from(modeSel.options)) o.hidden = o.disabled = !p.modes!.includes(o.value as Mode);
    modeSel.value = selectedMode(p);
    $<HTMLInputElement>('engine-key').value = apiKeys.get(p.id) ?? '';
    const link = $<HTMLAnchorElement>('engine-key-link');
    link.hidden = !p.keyUrl;
    if (p.keyUrl) link.href = p.keyUrl;
  }
  renderEngineNote();
}

function renderEngineNote() {
  const p = selectedProvider();
  const privacy = $('privacy');
  if (p.type === 'basic-pitch') {
    $('engine-note').textContent = 'Notes are detected on this device by a neural network.';
    privacy.textContent = PRIVACY_LOCAL;
    privacy.classList.remove('remote');
    return;
  }
  const mode = selectedMode(p);
  const sent = mode === 'audio' ? 'the selected audio' : 'the detected note list (not the audio)';
  $('engine-note').textContent = [
    mode === 'audio'
      ? `${p.label} listens to the recording and writes the notes. Sensitivity has no effect; trim to short passages.`
      : `Basic Pitch detects notes here, then ${p.label} removes overtones and fixes octave and timing errors.`,
    'Press Transcribe again after changing sensitivity or the engine.',
    p.note ?? '',
  ].filter(Boolean).join(' ');
  privacy.textContent = `${p.label} is selected: Transcribe sends ${sent} to ${new URL(p.baseUrl!).host}. Nothing is saved on your device.`;
  privacy.classList.add('remote');
}

$('engine').addEventListener('change', renderEngine);
$('engine-mode').addEventListener('change', renderEngineNote);
$<HTMLInputElement>('engine-key').addEventListener('input', (e) => {
  const v = (e.target as HTMLInputElement).value.trim();
  if (v) apiKeys.set(selectedProvider().id, v);
  else apiKeys.delete(selectedProvider().id);
});

async function initEngines() {
  const loaded = await loadProviders();
  providers = loaded.providers;
  const sel = $<HTMLSelectElement>('engine');
  sel.innerHTML = providers.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`).join('');
  sel.value = loaded.defaultId;
  renderEngine();
  for (const w of loaded.warnings) console.warn(`[providers.json] ${w}`);
  if (loaded.warnings.length && !busy && !source) setStatus(loaded.warnings[0], true);
}

// ------------------------------------------------------------------ source: tabs

document.querySelectorAll<HTMLButtonElement>('.seg button').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.seg button').forEach((x) => x.classList.toggle('active', x === b));
    $('src-file').hidden = b.dataset.src !== 'file';
    $('src-youtube').hidden = b.dataset.src !== 'youtube';
  };
});

function setSource(buffer: AudioBuffer, name: string, previewBlob: Blob) {
  source = { buffer, name };
  model = null;
  current = null;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(previewBlob);
  $<HTMLAudioElement>('preview').src = previewUrl;
  $('loaded').hidden = false;
  $('loaded-name').textContent = name;
  $('loaded-dur').textContent = formatTime(buffer.duration);
  $<HTMLInputElement>('trim-start').value = '0';
  $<HTMLInputElement>('trim-end').value = buffer.duration.toFixed(1);
  $<HTMLInputElement>('trim-end').max = buffer.duration.toFixed(1);
  const title = $<HTMLInputElement>('title');
  title.value = name.replace(/\.[a-z0-9]+$/i, '');
  $<HTMLButtonElement>('go').disabled = false;
  setStatus(buffer.duration > 300 ? 'Long recording: trimming to the section you need makes transcription faster.' : '');
}

const fileInput = $<HTMLInputElement>('file-input');
fileInput.addEventListener('change', () => fileInput.files?.[0] && loadFile(fileInput.files[0]));
const drop = $('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  const f = e.dataTransfer?.files?.[0];
  if (f) void loadFile(f);
});

async function loadFile(file: File) {
  setStatus('Decoding audio…');
  try {
    const buffer = await decodeFile(file);
    setSource(buffer, file.name, file);
  } catch {
    setStatus('Could not read that file. Use an MP3 or WAV file.', true);
  }
  fileInput.value = '';
}

// ------------------------------------------------------------------ source: YouTube

let capture: TabCapture | null = null;
let captureTimer = 0;

$('yt-load').onclick = () => {
  const id = parseYouTubeId($<HTMLInputElement>('yt-url').value);
  if (!id) { $('yt-status').textContent = 'That does not look like a YouTube link.'; $('yt-stage').hidden = true; return; }
  $<HTMLIFrameElement>('yt-frame').src = `https://www.youtube-nocookie.com/embed/${id}?rel=0&modestbranding=1`;
  $('yt-stage').hidden = false;
  $('yt-status').textContent = '';
  $('yt-stage').dataset.vid = id;
};
$<HTMLInputElement>('yt-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('yt-load').click(); });

$('yt-capture').onclick = async () => {
  const btn = $<HTMLButtonElement>('yt-capture');
  if (capture) { finishCapture(); return; }
  try {
    capture = await startTabCapture(() => finishCapture());
    btn.textContent = 'Stop';
    btn.classList.replace('primary', 'rec');
    captureTimer = window.setInterval(() => {
      if (!capture) return;
      $('yt-status').textContent = `Recording ${formatTime(capture.seconds())}. Play the video now.`;
      $('yt-level').style.width = `${Math.min(100, capture.level() * 160)}%`;
    }, 150);
  } catch (err) {
    capture = null;
    $('yt-status').textContent = err instanceof Error && err.name !== 'NotAllowedError' ? err.message : 'Capture was cancelled.';
  }
};

function finishCapture() {
  if (!capture) return;
  const { samples, sampleRate } = capture.stop();
  capture = null;
  clearInterval(captureTimer);
  $('yt-level').style.width = '0';
  const btn = $<HTMLButtonElement>('yt-capture');
  btn.textContent = 'Start capture';
  btn.classList.replace('rec', 'primary');
  if (samples.length < sampleRate) {
    $('yt-status').textContent = 'Less than a second was recorded. Play the video while capturing.';
    return;
  }
  let peak = 0;
  for (let i = 0; i < samples.length; i += 64) peak = Math.max(peak, Math.abs(samples[i]));
  if (peak < 0.005) {
    $('yt-status').textContent = 'The capture was silent. Make sure "Share tab audio" is on and the video is playing.';
    return;
  }
  $('yt-status').textContent = `Captured ${formatTime(samples.length / sampleRate)}.`;
  setSource(floatToAudioBuffer(samples, sampleRate), `YouTube ${$('yt-stage').dataset.vid ?? ''}`.trim(), encodeWav(samples, sampleRate));
}

// ------------------------------------------------------------------ transcription

function setStatus(text: string, error = false) {
  const s = $('status');
  s.textContent = text;
  s.style.color = error ? '#b03a2e' : '';
}
function setProgress(p: number | null) {
  $('progress').hidden = p === null;
  if (p !== null) $('progress-bar').style.width = `${Math.round(p * 100)}%`;
}
function formatTime(s: number) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

$('go').onclick = () => void transcribe();

/** AI requests carry the audio inline; above this the providers reject it. */
const MAX_AUDIO_BASE64 = 14 * 1024 * 1024;
const AI_SAMPLE_RATE = 16000;

async function transcribe() {
  if (!source || busy) return;
  const provider = selectedProvider();
  const mode = selectedMode(provider);
  const ai = provider.type !== 'basic-pitch';
  const apiKey = apiKeys.get(provider.id) ?? '';
  if (ai && provider.requiresKey !== false && !apiKey) {
    setStatus(`Enter your ${provider.label} API key first.`, true);
    $('engine-key').focus();
    return;
  }
  busy = true;
  $<HTMLButtonElement>('go').disabled = true;
  try {
    const t0 = parseFloat($<HTMLInputElement>('trim-start').value) || 0;
    const t1 = parseFloat($<HTMLInputElement>('trim-end').value) || source.buffer.duration;
    const key = `${source.name}|${source.buffer.length}|${t0}|${t1}`;
    if ((!ai || mode === 'refine') && (!model || model.key !== key)) {
      setStatus('Preparing audio…');
      setProgress(0);
      const samples = await prepareForModel(source.buffer, t0, t1);
      setStatus('Listening for notes… (first run loads the model)');
      const output = await runModel(samples, (p) => setProgress(p));
      model = { key, output };
    }
    setProgress(null);

    if (!ai) {
      current = { kind: 'model' };
    } else {
      const model_ = $<HTMLSelectElement>('engine-model').value;
      const { opts, strings, inst } = detectSettings();
      const start = Math.max(0, Math.min(t0, source.buffer.duration));
      const duration = Math.max(0.5, Math.min(t1, source.buffer.duration) - start);
      let audioBase64: string | undefined;
      let draft: RawNote[] | undefined;
      if (mode === 'audio') {
        setStatus('Preparing audio…');
        const samples = await prepareForModel(source.buffer, t0, t1, AI_SAMPLE_RATE);
        audioBase64 = await blobToBase64(encodeWav(samples, AI_SAMPLE_RATE));
        if (audioBase64.length > MAX_AUDIO_BASE64) {
          throw new Error(`The selection is too long to send (${formatTime(duration)}). Trim it to about ${formatTime((MAX_AUDIO_BASE64 * 3) / 4 / (AI_SAMPLE_RATE * 2))} or less.`);
        }
      } else {
        draft = detectNotes(model!.output, opts);
        if (!draft.length) throw new Error('Basic Pitch found no notes to send. Try a higher sensitivity.');
      }
      setStatus(`Asking ${provider.label} (${model_})… this can take a minute.`);
      const notes = await askProvider({
        provider,
        model: model_,
        apiKey,
        mode,
        audioBase64,
        draft,
        context: {
          instrument: inst.label,
          tuning: strings.map(midiToNoteName).join(' '),
          melodyOnly: $<HTMLInputElement>('melody').checked,
          minMidi: opts.minMidi,
          maxMidi: opts.maxMidi,
          duration,
        },
      });
      current = { kind: 'ai', notes, label: `${provider.label} · ${model_}${mode === 'refine' ? ' (corrected)' : ''}` };
    }
    await process();
  } catch (err) {
    console.error(err);
    setProgress(null);
    setStatus(`Transcription failed: ${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    busy = false;
    $<HTMLButtonElement>('go').disabled = !source;
  }
}

let reprocessTimer = 0;
function scheduleReprocess() {
  if (!current) return;
  clearTimeout(reprocessTimer);
  reprocessTimer = window.setTimeout(() => void process(), 350);
}

/** Detection settings from the form: thresholds, length and the pitch range the instrument can use. */
function detectSettings(): { opts: DetectOptions; strings: number[]; inst: (typeof INSTRUMENTS)[InstrumentId] } {
  const inst = INSTRUMENTS[instrument];
  const strings = parseTuning($<HTMLInputElement>('tuning-text').value) ?? inst.tunings[0].strings.map((s) => noteNameToMidi(s)!);
  const fold = $<HTMLInputElement>('fold').checked;
  const sens = parseInt($<HTMLInputElement>('sens').value, 10) / 100; // 0..1
  const lowest = Math.min(...strings);
  const highest = Math.max(...strings) + inst.maxFret;
  return {
    inst,
    strings,
    opts: {
      onsetThreshold: 0.75 - sens * 0.5, // sensitivity 0 → 0.75, 100 → 0.25
      frameThreshold: 0.45 - sens * 0.3,
      minNoteMs: parseInt($<HTMLInputElement>('minlen').value, 10),
      minMidi: Math.max(21, fold ? lowest - 24 : lowest),
      maxMidi: Math.min(108, fold ? highest + 12 : highest),
    },
  };
}

async function process() {
  if (!current || (current.kind === 'model' && !model)) return;
  const { opts, strings, inst } = detectSettings();
  const fold = $<HTMLInputElement>('fold').checked;
  const melodyOnly = $<HTMLInputElement>('melody').checked;

  setStatus('Writing the score…');
  await new Promise((r) => setTimeout(r, 20));

  const notes = current.kind === 'model' ? detectNotes(model!.output, opts) : filterNotes(current.notes, opts);
  if (notes.length === 0) {
    setStatus('No notes were found. Try a higher sensitivity or a different section.', true);
    return;
  }

  const bpmInput = parseInt($<HTMLInputElement>('bpm').value, 10);
  const tempo = estimateTempo(notes, bpmInput >= 30 && bpmInput <= 300 ? bpmInput : undefined);
  const keySel = $<HTMLSelectElement>('key').value;
  const key = keySel === 'auto' ? estimateKey(notes) : keyFromTonic(parseInt(keySel, 10), keySel.endsWith('minor') ? 'minor' : 'major');
  const [num, den] = $<HTMLSelectElement>('timesig').value.split('/').map(Number);
  const time: TimeSig = { num, den };

  const slices = quantize(notes, {
    bpm: tempo.bpm,
    origin: tempo.origin,
    gridTicks: parseInt($<HTMLSelectElement>('grid').value, 10),
    melodyOnly,
    maxPolyphony: inst.maxPolyphony,
  });
  const fretted = assignFrets(slices, { strings, maxFret: inst.maxFret, foldOctaves: fold });
  const measures = layoutMeasures(fretted.slices, time);
  const title = $<HTMLInputElement>('title').value.trim() || 'Untitled';
  const tuningName = strings.map(midiToNoteName).join(' ');
  musicXml = buildMusicXml(measures, {
    title,
    instrumentName: inst.label,
    midiProgram: inst.midiProgram,
    bpm: tempo.bpm,
    key,
    time,
    strings,
  });

  const chips: [string, boolean?][] = [
    [`♩ = ${tempo.bpm}${bpmInput ? '' : ' (detected)'}`],
    [`${key.name}${keySel === 'auto' ? ' (detected)' : ''}`],
    [`${time.num}/${time.den}`],
    [`${measures.length} bars · ${fretted.slices.length} ${melodyOnly ? 'notes' : 'notes/chords'}`],
    [`${inst.label}: ${tuningName}`],
    [current.kind === 'ai' ? current.label : 'Basic Pitch'],
  ];
  if (fretted.folded) chips.push([`${fretted.folded} notes moved by octave`, true]);
  if (fretted.dropped) chips.push([`${fretted.dropped} unplayable notes left out`, true]);
  $('chips').innerHTML = chips.map(([t, w]) => `<span class="chip${w ? ' warn' : ''}">${escapeHtml(t)}</span>`).join('');

  $('result').hidden = false;
  if (!viewer) {
    viewer = createViewer($('sheet'), $('sheet-wrap'));
    viewer.onPlayerReady(() => { $<HTMLButtonElement>('play').disabled = false; $<HTMLButtonElement>('stop').disabled = false; });
    viewer.onPlayerState((playing) => { $('play').textContent = playing ? '❚❚ Pause' : '▶ Play'; });
  }
  await viewer.show(musicXml);
  setStatus('Done. Change any setting above and the score updates.');
  if (!$('result').dataset.scrolled) {
    $('result').dataset.scrolled = '1';
    $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

// Settings that only need the cheap re-processing step.
['melody', 'fold', 'bpm', 'timesig', 'grid', 'key', 'sens', 'minlen', 'title'].forEach((id) =>
  $(id).addEventListener(id === 'title' || id === 'bpm' ? 'change' : 'input', scheduleReprocess),
);
$('minlen').addEventListener('input', () => { $('minlen-val').textContent = `${$<HTMLInputElement>('minlen').value} ms`; });

// ------------------------------------------------------------------ playback & export

$('play').onclick = () => viewer?.playPause();
$('stop').onclick = () => viewer?.stop();

const baseName = () => ($<HTMLInputElement>('title').value.trim() || 'transcription').replace(/[^\p{L}\p{N} _.-]+/gu, '').trim() || 'transcription';

$('exp-xml').onclick = () => musicXml && download(musicXml, `${baseName()}.musicxml`, 'application/vnd.recordare.musicxml+xml');
$('exp-gp').onclick = () => viewer && download(viewer.exportGp(), `${baseName()}.gp`, 'application/octet-stream');
$('exp-midi').onclick = () => viewer && download(viewer.exportMidi(), `${baseName()}.mid`, 'audio/midi');
$('exp-pdf').onclick = async () => {
  if (!viewer) return;
  const b = $<HTMLButtonElement>('exp-pdf');
  b.disabled = true;
  b.textContent = 'Preparing…';
  try {
    await viewer.exportPdf(`${baseName()}.pdf`);
  } catch (err) {
    setStatus(`PDF export failed: ${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    b.disabled = false;
    b.textContent = 'PDF';
  }
};

selectInstrument('guitar');
void initEngines();
