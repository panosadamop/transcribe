// Score rendering, playback and exports (PDF, MusicXML, Guitar Pro, MIDI) using alphaTab.
import * as alphaTab from '@coderline/alphatab';
import { jsPDF } from 'jspdf';

export interface Viewer {
  show(musicXml: string): Promise<void>;
  playPause(): void;
  stop(): void;
  onPlayerState(cb: (playing: boolean) => void): void;
  onPlayerReady(cb: () => void): void;
  exportPdf(fileName: string): Promise<void>;
  exportGp(): Uint8Array;
  exportMidi(): Uint8Array;
  destroy(): void;
}

export function createViewer(container: HTMLElement, scrollElement: HTMLElement): Viewer {
  const api = new alphaTab.AlphaTabApi(container, {
    core: {
      engine: 'html5', // canvas output, so PDF export can copy the pixels exactly
      useWorkers: false,
      enableLazyLoading: false,
      fontDirectory: new URL('font/', document.baseURI).href,
    },
    display: { scale: 1.0, layoutMode: alphaTab.LayoutMode.Page, staveProfile: alphaTab.StaveProfile.Default },
    player: {
      enablePlayer: true,
      enableCursor: true,
      enableUserInteraction: true,
      soundFont: new URL('soundfont/sonivox.sf2', document.baseURI).href,
      scrollElement,
    },
  } as alphaTab.json.SettingsJson);

  let renderDone: (() => void) | null = null;
  let lastXml = '';
  api.postRenderFinished.on(() => {
    renderDone?.();
    renderDone = null;
  });

  return {
    show(musicXml: string) {
      lastXml = musicXml;
      const score = loadScore(musicXml, api.settings);
      return new Promise<void>((resolve) => {
        renderDone = resolve;
        api.renderScore(score);
      });
    },
    playPause: () => api.playPause(),
    stop: () => api.stop(),
    onPlayerState: (cb) => api.playerStateChanged.on((e) => cb(e.state === alphaTab.synth.PlayerState.Playing)),
    onPlayerReady: (cb) => api.playerReady.on(cb),
    exportGp() {
      return new alphaTab.exporter.Gp7Exporter().export(api.score!, api.settings);
    },
    exportMidi() {
      const file = new alphaTab.midi.MidiFile();
      const handler = new alphaTab.midi.AlphaSynthMidiFileHandler(file, true);
      new alphaTab.midi.MidiFileGenerator(api.score!, api.settings, handler).generate();
      return file.toBinary();
    },
    async exportPdf(fileName: string) {
      await exportPdf(lastXml, fileName);
    },
    destroy: () => api.destroy(),
  };
}

function loadScore(musicXml: string, settings: alphaTab.Settings): alphaTab.model.Score {
  return alphaTab.importer.ScoreLoader.loadScoreFromBytes(new TextEncoder().encode(musicXml), settings);
}

/** Render off-screen at a fixed page width and double resolution, then build the PDF. */
async function exportPdf(musicXml: string, fileName: string): Promise<void> {
  if (!musicXml) throw new Error('Nothing rendered yet.');
  const SCALE = 2.5;
  const host = document.createElement('div');
  host.style.cssText = `position:fixed;left:-20000px;top:0;width:${Math.round(760 * SCALE)}px;background:#fff;`;
  document.body.appendChild(host);
  const api = new alphaTab.AlphaTabApi(host, {
    core: { engine: 'html5', useWorkers: false, enableLazyLoading: false, fontDirectory: new URL('font/', document.baseURI).href },
    display: { scale: SCALE, layoutMode: alphaTab.LayoutMode.Page, staveProfile: alphaTab.StaveProfile.Default },
    player: { enablePlayer: false },
  } as alphaTab.json.SettingsJson);
  try {
    await new Promise<void>((resolve) => {
      api.postRenderFinished.on(() => resolve());
      api.renderScore(loadScore(musicXml, api.settings));
    });
    await pdfFromCanvases(host, fileName);
  } finally {
    api.destroy();
    host.remove();
  }
}

/** Lay the rendered canvas pieces out on A4 pages, never cutting a system in half. */
async function pdfFromCanvases(container: HTMLElement, fileName: string): Promise<void> {
  const surface = container.querySelector<HTMLElement>('.at-surface');
  if (!surface) throw new Error('Nothing rendered yet.');
  const sRect = surface.getBoundingClientRect();
  const pieces = [...surface.querySelectorAll<HTMLCanvasElement>('canvas')]
    .map((c) => {
      const r = c.getBoundingClientRect();
      return { c, x: r.left - sRect.left, y: r.top - sRect.top, w: r.width, h: r.height };
    })
    .filter((p) => p.w > 0 && p.h > 0)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  if (!pieces.length) throw new Error('Nothing rendered yet.');

  // Group pieces that share a row so they stay together.
  const rows: { y: number; h: number; items: typeof pieces }[] = [];
  for (const p of pieces) {
    const row = rows.find((r) => Math.abs(r.y - p.y) < 1);
    if (row) { row.items.push(p); row.h = Math.max(row.h, p.h); }
    else rows.push({ y: p.y, h: p.h, items: [p] });
  }

  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait', compress: true });
  const pageW = 210, pageH = 297, margin = 10;
  const contentW = pageW - margin * 2;
  const surfaceW = Math.max(...pieces.map((p) => p.x + p.w));
  const k = contentW / surfaceW; // px -> mm
  let cursor = margin;
  let first = true;
  for (const row of rows) {
    const hmm = row.h * k;
    if (!first && cursor + hmm > pageH - margin) {
      doc.addPage();
      cursor = margin;
    }
    first = false;
    for (const it of row.items) {
      doc.addImage(it.c.toDataURL('image/png'), 'PNG', margin + it.x * k, cursor, it.w * k, it.h * k, undefined, 'FAST');
    }
    cursor += hmm;
  }
  const total = doc.getNumberOfPages();
  for (let i = 1; i <= total; i++) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setTextColor(120);
    doc.text(`${i} / ${total}`, pageW - margin, pageH - 5, { align: 'right' });
  }
  doc.save(fileName);
}

export function download(data: Uint8Array | string, fileName: string, mime: string): void {
  const blob = new Blob([data as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
