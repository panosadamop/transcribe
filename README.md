# TabScribe

Turn an MP3/WAV file or a YouTube video into **tablature + standard notation** for
**guitar, oud, saz (bağlama) or bouzouki**, then export to **PDF**, **MuseScore (MusicXML)**,
**Guitar Pro** or **MIDI**.

Everything runs in the browser and is written in TypeScript. With the default engine (Basic Pitch)
audio is never uploaded. You can also choose an AI provider (Claude, ChatGPT, Gemini or any
OpenAI-compatible API) listed in `public/providers.json`. Nothing is stored on the device: no cookies, localStorage, IndexedDB or service worker.
`public/_headers` also sends `Cache-Control: no-store`. The site is fully static, so it
runs on Cloudflare Pages without Functions.

## How it works

| Step | Code | What happens |
| --- | --- | --- |
| Input | `src/audio.ts` | Files are decoded with the Web Audio API. For YouTube, the video is embedded and the **tab's own audio** is captured with `getDisplayMedia` while it plays. Nothing is downloaded from YouTube servers. |
| Notes | `src/transcribe.ts` | Spotify's **Basic Pitch** neural network (TensorFlow.js, model in `public/model`) detects polyphonic notes. Overtones are filtered out. |
| Notes (AI) | `src/providers.ts` | Optional. An AI provider either listens to the audio itself, or corrects the Basic Pitch draft. See [AI providers](#ai-providers). |
| Rhythm & key | `src/music.ts` | Tempo and beat phase come from onset autocorrelation. The key comes from Krumhansl–Schmuckler profiles. Notes are quantised to the grid and split into bars with ties. |
| Fingering | `src/music.ts` | A Viterbi search over every playable string/fret combination minimises hand movement and stretches. It works with any tuning, including re-entrant saz tunings. |
| Score | `src/musicxml.ts`, `src/render.ts` | A MusicXML 4.0 part with a notation staff and a TAB staff is written. **alphaTab** engraves it, plays it back and exports Guitar Pro/MIDI. The PDF is rendered off-screen at high resolution and laid out on A4 pages with jsPDF. |

### Instruments and tunings

- **Guitar**: Standard, Drop D, DADGAD, Eb, Open G (20 frets)
- **Bouzouki**: Greek tetrachordo C F A D, trichordo D A D, Irish GDAD (24 frets)
- **Oud**: Arabic C F A D G C, Turkish E A B E A D (fretless, numbers are semitone positions)
- **Saz / Bağlama**: Bağlama düzeni, Bozuk düzen (tab lines are alt, orta, üst)

Every tuning can be edited in the "Strings" box (top tab line first, e.g. `A3 D3 G3`).

## AI providers

The engine picker in step 3 is filled from **`public/providers.json`**. The app reads the file when it starts, so you can
edit it in `public/` (or in `dist/` after a build) without rebuilding. Remove a provider, or set `"enabled": false` to hide it.

```json
{
  "default": "basic-pitch",
  "providers": [
    { "id": "basic-pitch", "label": "Basic Pitch (in your browser, private)", "type": "basic-pitch" },
    { "id": "claude", "label": "Claude (Anthropic)", "type": "anthropic",
      "models": ["claude-sonnet-5-5", "claude-opus-5-5"], "modes": ["refine"] },
    { "id": "gemini", "label": "Gemini (Google)", "type": "gemini",
      "models": ["gemini-3.8-flash"], "modes": ["audio", "refine"] }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `id`, `label` | Unique id and the name shown in the picker. `default` (top level) names the provider selected at start. |
| `type` | `basic-pitch`, `anthropic` (Claude), `gemini`, or `openai`. Use `openai` for OpenAI and for **any OpenAI-compatible API**: OpenRouter, Groq, Mistral, DeepSeek, Together, Azure OpenAI, Ollama, LM Studio, vLLM… |
| `baseUrl` | API address. Defaults: `https://api.anthropic.com`, `https://api.openai.com/v1`, `https://generativelanguage.googleapis.com/v1beta`. |
| `models` | Model ids offered in the Model list (first is the default). Update them as providers release new models. |
| `modes` | `audio`: the AI listens to the recording (WAV, 16 kHz mono, sent inline, about 5 minutes at most). `refine`: Basic Pitch detects notes in the browser and only the note list is sent, so the AI can remove overtones and fix octave and timing errors. Claude's API does not accept audio, so Claude is `refine` only. |
| `requiresKey` | Default `true`. Set `false` for local servers such as Ollama. |
| `keyUrl`, `note` | Optional link to get a key, and an extra hint shown under the picker. |
| `maxTokens`, `temperature` | Optional generation settings (default `maxTokens`: 16000). |
| `maxTokensField` | `openai` type: `max_tokens` (default, widest support) or `max_completion_tokens` (needed by api.openai.com). |
| `jsonMode` | `openai` type: send `response_format: json_object`. Leave it off for models that reject it. |
| `headers`, `auth` | Extra HTTP headers, and where the key goes, e.g. `"auth": { "header": "api-key" }` for Azure OpenAI. |

**API keys are never put in the config file**, because `providers.json` is served publicly with the site. You type the key
into the page and it stays in memory until the tab is closed. Requests go straight from the browser to the provider
(no server in between), so the provider must allow browser requests (CORS). Anthropic, OpenAI, Gemini and OpenRouter do.
For Ollama, start it with `OLLAMA_ORIGINS` set to the site's address.

When an AI provider is selected, the header says what will be sent and to which host.

## Run locally

```bash
npm install
npm run dev        # http://localhost:5173
```

## Deploy to Cloudflare Pages

**Option A: from your machine (Wrangler)**

```bash
npx wrangler login
npm run deploy     # builds, then: wrangler pages deploy dist --project-name tabscribe
```

**Option B: connect a Git repository** in the Cloudflare dashboard → Workers & Pages → Create → Pages:

- Build command: `npm run build`
- Build output directory: `dist`
- Environment variable: `NODE_VERSION = 22`

## Limits worth knowing

- Automatic transcription is a draft. Solo instruments with clear recordings work best. A full band mix gives
  many extra notes, so use **Melody only** and trim the audio to the passage you need.
- AI transcription quality depends heavily on the model. Treat it as another draft and compare it with Basic Pitch.
  Changing Sensitivity does not call the AI again: press Transcribe.
- Microtonal maqam/makam intervals are rounded to the nearest semitone.
- YouTube capture needs desktop Chrome or Edge, because tab audio sharing is not available in Firefox/Safari.
  Some videos block embedding.
- The tempo is detected as quarter notes per minute. Set it by hand if the detector picks half or double time.

## Licences of bundled components

Basic Pitch model and code: Apache-2.0 (Spotify). alphaTab: MPL-2.0. Bravura font: SIL OFL.
Sonivox soundfont: Apache-2.0. jsPDF: MIT.
