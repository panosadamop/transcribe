// Audio input. Everything stays in memory: files are decoded in the browser and
// YouTube audio is captured live from this browser tab while the video plays.

export const MODEL_SAMPLE_RATE = 22050;

export async function decodeFile(file: File): Promise<AudioBuffer> {
  const bytes = await file.arrayBuffer();
  const ctx = new AudioContext();
  try {
    return await ctx.decodeAudioData(bytes);
  } finally {
    void ctx.close();
  }
}

/** Mix down to mono, trim, and resample (default: the model's 22 050 Hz). */
export async function prepareForModel(
  buffer: AudioBuffer,
  startSec = 0,
  endSec = buffer.duration,
  sampleRate = MODEL_SAMPLE_RATE,
): Promise<Float32Array> {
  const start = Math.max(0, Math.min(startSec, buffer.duration));
  const end = Math.max(start + 0.5, Math.min(endSec || buffer.duration, buffer.duration));
  const length = Math.ceil((end - start) * sampleRate);
  const offline = new OfflineAudioContext(1, length, sampleRate);
  const src = offline.createBufferSource();
  src.buffer = buffer;
  src.connect(offline.destination);
  src.start(0, start, end - start);
  const rendered = await offline.startRendering();
  const data = rendered.getChannelData(0);
  // Normalise peak to 0.9 so quiet recordings still trigger the model.
  let peak = 0;
  for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
  if (peak > 0 && peak < 0.9) {
    const g = 0.9 / peak;
    for (let i = 0; i < data.length; i++) data[i] *= g;
  }
  return data;
}

export function floatToAudioBuffer(samples: Float32Array, sampleRate: number): AudioBuffer {
  const buf = new AudioBuffer({ length: samples.length, sampleRate, numberOfChannels: 1 });
  buf.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
  return buf;
}

/** Encode mono float samples as a 16-bit WAV blob (in memory, used for the preview player). */
export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const out = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); out.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
  out.setUint32(24, sampleRate, true); out.setUint32(28, sampleRate * 2, true);
  out.setUint16(32, 2, true); out.setUint16(34, 16, true); w(36, 'data');
  out.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([out.buffer], { type: 'audio/wav' });
}

// ---------------------------------------------------------------- YouTube

export function parseYouTubeId(input: string): string | null {
  const s = input.trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
    if (host === 'youtu.be') return u.pathname.slice(1, 12) || null;
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      const v = u.searchParams.get('v');
      if (v) return v.slice(0, 11);
      const m = /\/(embed|shorts|live|v)\/([\w-]{11})/.exec(u.pathname);
      if (m) return m[2];
    }
  } catch { /* not a URL */ }
  return null;
}

const RECORDER_WORKLET = `
class Rec extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0];
    if (ch && ch.length) {
      const n = ch[0].length, mono = new Float32Array(n);
      for (let c = 0; c < ch.length; c++) for (let i = 0; i < n; i++) mono[i] += ch[c][i] / ch.length;
      this.port.postMessage(mono, [mono.buffer]);
    }
    return true;
  }
}
registerProcessor('tab-recorder', Rec);`;

export interface TabCapture {
  stop(): { samples: Float32Array; sampleRate: number };
  seconds(): number;
  level(): number;
}

/**
 * Capture the audio of this browser tab (where the YouTube player is embedded).
 * The user picks "This tab" and ticks "Share tab audio" in the browser's dialog.
 */
export async function startTabCapture(onEnded: () => void): Promise<TabCapture> {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('This browser cannot capture tab audio. Use Chrome or Edge on a desktop computer.');
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    // Chrome-specific hints: offer the current tab first and keep its audio playing locally.
    preferCurrentTab: true,
    selfBrowserSurface: 'include',
    systemAudio: 'include',
    suppressLocalAudioPlayback: false,
  } as DisplayMediaStreamOptions);
  const audioTracks = stream.getAudioTracks();
  if (audioTracks.length === 0) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('No audio was shared. Choose "This tab" and turn on "Share tab audio".');
  }

  const ctx = new AudioContext();
  const url = URL.createObjectURL(new Blob([RECORDER_WORKLET], { type: 'text/javascript' }));
  await ctx.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);
  const source = ctx.createMediaStreamSource(new MediaStream(audioTracks));
  const node = new AudioWorkletNode(ctx, 'tab-recorder');
  const chunks: Float32Array[] = [];
  let total = 0;
  let lastLevel = 0;
  node.port.onmessage = (e: MessageEvent<Float32Array>) => {
    chunks.push(e.data);
    total += e.data.length;
    let p = 0;
    for (let i = 0; i < e.data.length; i++) p = Math.max(p, Math.abs(e.data[i]));
    lastLevel = lastLevel * 0.9 + p * 0.1;
  };
  source.connect(node);
  const mute = ctx.createGain();
  mute.gain.value = 0; // keep the graph running without playing the audio twice
  node.connect(mute).connect(ctx.destination);
  audioTracks[0].addEventListener('ended', onEnded);

  let stopped = false;
  return {
    seconds: () => total / ctx.sampleRate,
    level: () => lastLevel,
    stop() {
      if (!stopped) {
        stopped = true;
        stream.getTracks().forEach((t) => t.stop());
        source.disconnect();
        node.disconnect();
        void ctx.close();
      }
      const samples = new Float32Array(total);
      let o = 0;
      for (const c of chunks) { samples.set(c, o); o += c.length; }
      chunks.length = 0;
      return { samples, sampleRate: ctx.sampleRate };
    },
  };
}
