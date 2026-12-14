// Transcription engines. The list comes from public/providers.json, read at start-up,
// so providers can be added, removed or changed without rebuilding the app.
//
// Engine types:
//   basic-pitch  the built-in neural network, runs in the browser, nothing leaves the device
//   anthropic    Claude (Messages API)
//   openai       OpenAI and every OpenAI-compatible API: OpenRouter, Groq, Mistral, DeepSeek,
//                Together, Azure (with "auth"), Ollama, LM Studio, vLLM…
//   gemini       Google Gemini (generateContent)
//
// Methods ("modes"):
//   audio   the AI listens to the recording itself and writes the notes
//   refine  Basic Pitch detects the notes in the browser, then the AI cleans that draft up
//           (only the note list is sent, never the audio)
//
// API keys are typed into the page and held in memory only, like everything else in the app.
// Never put a key in providers.json: that file is served publicly with the site.

import type { RawNote } from './transcribe';

export type ProviderType = 'basic-pitch' | 'anthropic' | 'openai' | 'gemini';
export type Mode = 'audio' | 'refine';

export interface ProviderConfig {
  id: string;
  label: string;
  type: ProviderType;
  /** Set to false to hide the provider without deleting it. */
  enabled?: boolean;
  baseUrl?: string;
  models?: string[];
  modes?: Mode[];
  /** Default true. Set false for local servers such as Ollama. */
  requiresKey?: boolean;
  /** Link shown next to the key field. */
  keyUrl?: string;
  /** Extra hint shown under the engine picker. */
  note?: string;
  maxTokens?: number;
  /** OpenAI type only: "max_tokens" (default, widest support) or "max_completion_tokens" (api.openai.com). */
  maxTokensField?: string;
  temperature?: number;
  /** OpenAI type only: send response_format json_object. Leave off for models that reject it. */
  jsonMode?: boolean;
  /** Extra HTTP headers sent with every request. */
  headers?: Record<string, string>;
  /** Override where the key goes, e.g. { "header": "api-key" } for Azure OpenAI. */
  auth?: { header: string; prefix?: string };
}

const TYPES: ProviderType[] = ['basic-pitch', 'anthropic', 'openai', 'gemini'];
const DEFAULT_BASE: Partial<Record<ProviderType, string>> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};
/** Providers whose API cannot take audio input. */
const NO_AUDIO: ProviderType[] = ['anthropic'];

export const BUILT_IN: ProviderConfig = { id: 'basic-pitch', label: 'Basic Pitch (in your browser, private)', type: 'basic-pitch' };

export interface LoadedProviders {
  providers: ProviderConfig[];
  defaultId: string;
  warnings: string[];
}

export async function loadProviders(): Promise<LoadedProviders> {
  const warnings: string[] = [];
  let raw: unknown;
  try {
    const res = await fetch(new URL('providers.json', document.baseURI).href, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    raw = await res.json();
  } catch (err) {
    warnings.push(`providers.json could not be read (${err instanceof Error ? err.message : String(err)}). Only Basic Pitch is available.`);
    return { providers: [BUILT_IN], defaultId: BUILT_IN.id, warnings };
  }

  const list = Array.isArray((raw as { providers?: unknown })?.providers) ? (raw as { providers: unknown[] }).providers : [];
  const providers: ProviderConfig[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const p = item as ProviderConfig;
    const name = typeof p?.id === 'string' && p.id ? p.id : '(no id)';
    if (p?.enabled === false) continue;
    if (!p || typeof p.id !== 'string' || !p.id || seen.has(p.id)) { warnings.push(`Provider ${name}: missing or duplicate id, skipped.`); continue; }
    if (!TYPES.includes(p.type)) { warnings.push(`Provider ${name}: unknown type "${String(p.type)}", skipped.`); continue; }
    const cfg: ProviderConfig = { ...p, label: typeof p.label === 'string' && p.label ? p.label : p.id };
    if (cfg.type !== 'basic-pitch') {
      cfg.baseUrl = (cfg.baseUrl || DEFAULT_BASE[cfg.type]!).replace(/\/+$/, '');
      cfg.models = Array.isArray(cfg.models) ? cfg.models.filter((m) => typeof m === 'string' && m) : [];
      if (!cfg.models.length) { warnings.push(`Provider ${name}: no models listed, skipped.`); continue; }
      let modes = (Array.isArray(cfg.modes) && cfg.modes.length ? cfg.modes : ['audio', 'refine']).filter((m): m is Mode => m === 'audio' || m === 'refine');
      if (NO_AUDIO.includes(cfg.type) && modes.includes('audio')) {
        warnings.push(`Provider ${name}: this API does not accept audio, so only "refine" is offered.`);
        modes = modes.filter((m) => m !== 'audio');
      }
      if (!modes.length) modes = ['refine'];
      cfg.modes = modes;
    }
    seen.add(cfg.id);
    providers.push(cfg);
  }
  if (!providers.some((p) => p.type === 'basic-pitch')) providers.unshift(BUILT_IN);
  const wanted = (raw as { default?: unknown }).default;
  const defaultId = typeof wanted === 'string' && providers.some((p) => p.id === wanted) ? wanted : providers[0].id;
  return { providers, defaultId, warnings };
}

// ------------------------------------------------------------------ requests

export interface AiContext {
  instrument: string;
  tuning: string;
  melodyOnly: boolean;
  minMidi: number;
  maxMidi: number;
  duration: number; // seconds
}

export interface AiRequest {
  provider: ProviderConfig;
  model: string;
  apiKey: string;
  mode: Mode;
  context: AiContext;
  /** Base64 WAV, for mode "audio". */
  audioBase64?: string;
  /** Basic Pitch draft, for mode "refine". */
  draft?: RawNote[];
  signal?: AbortSignal;
}

const SYSTEM = `You are an expert music transcriber for plucked string instruments (guitar, oud, saz/bağlama, bouzouki).
You turn performances into precise note lists that will be engraved as standard notation and tablature.
Reply with JSON only, no prose and no code fences.`;

function buildPrompt(req: AiRequest): string {
  const c = req.context;
  const lines = [
    `Instrument: ${c.instrument}. Tuning (top tab line first): ${c.tuning}.`,
    `Playable range: MIDI ${c.minMidi} to ${c.maxMidi}.`,
    c.melodyOnly ? 'Write the melody only: one note at a time, no chords.' : 'Include chords and accompaniment where they are played.',
    `The clip lasts ${c.duration.toFixed(2)} seconds. Times are in seconds from the start of the clip.`,
  ];
  if (req.mode === 'audio') {
    lines.unshift('Listen to the attached recording and transcribe every note the instrument plays.');
  } else {
    lines.unshift(
      'Below is a draft note list made by an automatic pitch detector from a recording. It contains errors:',
      'overtones reported as extra notes (an octave, a twelfth or two octaves above a real note), octave mistakes,',
      'very short spurious notes, notes split in two, and missed repeated notes. Correct the draft so it matches what a',
      'musician most likely played. Keep correct notes and their timing as they are. Do not invent new material.',
    );
    lines.push('', 'Draft notes as start,end,midi,velocity (one per line):');
    for (const n of req.draft ?? []) lines.push(`${n.start.toFixed(3)},${n.end.toFixed(3)},${n.pitch},${n.amplitude.toFixed(2)}`);
  }
  lines.push(
    '',
    'Answer with exactly this JSON shape:',
    '{"notes":[[start,end,midi,velocity],...]}',
    'start and end are seconds (3 decimals), midi is an integer MIDI note number (60 = middle C), velocity is 0 to 1.',
    'Sort the notes by start time.',
  );
  return lines.join('\n');
}

export async function askProvider(req: AiRequest): Promise<RawNote[]> {
  const prompt = buildPrompt(req);
  let text: string;
  switch (req.provider.type) {
    case 'anthropic': text = await callAnthropic(req, prompt); break;
    case 'openai': text = await callOpenAi(req, prompt); break;
    case 'gemini': text = await callGemini(req, prompt); break;
    default: throw new Error(`${req.provider.label} is not an AI provider.`);
  }
  const notes = parseNotes(text, req.context.duration);
  if (!notes.length) throw new Error(`${req.provider.label} returned no usable notes.`);
  return notes;
}

function authHeaders(p: ProviderConfig, key: string, fallback: { header: string; prefix?: string }): Record<string, string> {
  if (!key) return {};
  const a = p.auth ?? fallback;
  return { [a.header]: `${a.prefix ?? ''}${key}` };
}

async function post(p: ProviderConfig, url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers, ...(p.headers ?? {}) },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    throw new Error(`Could not reach ${p.label} at ${new URL(url).origin}. Check the address, your connection, and that the server allows requests from this site (CORS).`);
  }
  const textBody = await res.text();
  let json: any = null;
  try { json = JSON.parse(textBody); } catch { /* not JSON */ }
  if (!res.ok) {
    const msg = json?.error?.message ?? json?.message ?? (typeof json?.error === 'string' ? json.error : '') ?? '';
    const hint = res.status === 401 || res.status === 403 ? ' Check the API key.' : res.status === 413 ? ' The audio is too large: trim it.' : '';
    throw new Error(`${p.label} answered ${res.status}${msg ? `: ${msg}` : ''}.${hint}`);
  }
  if (json === null) throw new Error(`${p.label} sent a response that is not JSON.`);
  return json;
}

async function callAnthropic(req: AiRequest, prompt: string): Promise<string> {
  const p = req.provider;
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: p.maxTokens ?? 16000,
    system: SYSTEM,
    messages: [{ role: 'user', content: prompt }],
  };
  if (p.temperature !== undefined) body.temperature = p.temperature;
  const json = await post(p, `${p.baseUrl}/v1/messages`, {
    'anthropic-version': '2023-06-01',
    // Needed for calls made straight from a web page; the key is the user's own and stays in this tab.
    'anthropic-dangerous-direct-browser-access': 'true',
    ...authHeaders(p, req.apiKey, { header: 'x-api-key' }),
  }, body, req.signal);
  if (json.stop_reason === 'max_tokens') throw new Error(`${p.label} ran out of output tokens. Trim the audio or raise maxTokens in providers.json.`);
  return (json.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
}

async function callOpenAi(req: AiRequest, prompt: string): Promise<string> {
  const p = req.provider;
  const userContent: unknown[] = [{ type: 'text', text: prompt }];
  if (req.mode === 'audio') userContent.push({ type: 'input_audio', input_audio: { data: req.audioBase64, format: 'wav' } });
  const body: Record<string, unknown> = {
    model: req.model,
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: userContent }],
    [p.maxTokensField || 'max_tokens']: p.maxTokens ?? 16000,
  };
  if (req.mode === 'audio') body.modalities = ['text'];
  if (p.temperature !== undefined) body.temperature = p.temperature;
  if (p.jsonMode) body.response_format = { type: 'json_object' };
  const json = await post(p, `${p.baseUrl}/chat/completions`,
    authHeaders(p, req.apiKey, { header: 'Authorization', prefix: 'Bearer ' }), body, req.signal);
  const choice = json.choices?.[0];
  if (choice?.finish_reason === 'length') throw new Error(`${p.label} ran out of output tokens. Trim the audio or raise maxTokens in providers.json.`);
  const content = choice?.message?.content;
  return typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: any) => c.text ?? '').join('') : '';
}

async function callGemini(req: AiRequest, prompt: string): Promise<string> {
  const p = req.provider;
  const parts: unknown[] = [{ text: prompt }];
  if (req.mode === 'audio') parts.push({ inlineData: { mimeType: 'audio/wav', data: req.audioBase64 } });
  const generationConfig: Record<string, unknown> = { responseMimeType: 'application/json', maxOutputTokens: p.maxTokens ?? 16000 };
  if (p.temperature !== undefined) generationConfig.temperature = p.temperature;
  const json = await post(p, `${p.baseUrl}/models/${encodeURIComponent(req.model)}:generateContent`,
    authHeaders(p, req.apiKey, { header: 'x-goog-api-key' }),
    { systemInstruction: { parts: [{ text: SYSTEM }] }, contents: [{ role: 'user', parts }], generationConfig },
    req.signal);
  if (json.promptFeedback?.blockReason) throw new Error(`${p.label} blocked the request (${json.promptFeedback.blockReason}).`);
  const cand = json.candidates?.[0];
  if (cand?.finishReason === 'MAX_TOKENS') throw new Error(`${p.label} ran out of output tokens. Trim the audio or raise maxTokens in providers.json.`);
  return (cand?.content?.parts ?? []).map((x: any) => x.text ?? '').join('');
}

// ------------------------------------------------------------------ response parsing

/** Accepts {"notes":[[s,e,m,v],…]}, {"notes":[{start,end,pitch,velocity},…]} or a bare array, even inside code fences. */
export function parseNotes(text: string, duration: number): RawNote[] {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  let data: unknown;
  try {
    data = JSON.parse(cleaned);
  } catch {
    const a = cleaned.indexOf('{'), b = cleaned.lastIndexOf('}');
    const c = cleaned.indexOf('['), d = cleaned.lastIndexOf(']');
    const useArray = c >= 0 && d > c && (a < 0 || c < a);
    const candidate = useArray ? cleaned.slice(c, d + 1) : a >= 0 && b > a ? cleaned.slice(a, b + 1) : '';
    try { data = JSON.parse(candidate); } catch { throw new Error('The AI answer could not be read as JSON. Try again or pick another model.'); }
  }
  const list: unknown[] = Array.isArray(data) ? data : Array.isArray((data as any)?.notes) ? (data as any).notes : [];
  const limit = duration + 1;
  const out: RawNote[] = [];
  for (const item of list) {
    let start: number, end: number, pitch: number, vel: number;
    if (Array.isArray(item)) [start, end, pitch, vel] = item.map(Number);
    else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      start = Number(o.start ?? o.s);
      end = Number(o.end ?? o.e ?? (Number(o.start) + Number(o.duration)));
      pitch = Number(o.pitch ?? o.midi ?? o.m);
      vel = Number(o.velocity ?? o.amplitude ?? o.v ?? 0.7);
    } else continue;
    if (![start, end, pitch].every(Number.isFinite) || start < 0 || start > limit || end <= start) continue;
    pitch = Math.round(pitch);
    if (pitch < 0 || pitch > 127) continue;
    if (!Number.isFinite(vel)) vel = 0.7;
    if (vel > 1) vel /= 127; // MIDI velocity given instead of 0..1
    out.push({ start, end: Math.min(end, limit), pitch, amplitude: Math.max(0.05, Math.min(1, vel)), bend: 0 });
  }
  return out.sort((x, y) => x.start - y.start || x.pitch - y.pitch);
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
