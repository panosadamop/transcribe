// MusicXML 4.0 writer: one part with two staves (standard notation + tablature),
// the layout MuseScore, Guitar Pro, Sibelius and Finale import as a linked notation/TAB pair.
import { DIV, spell, type KeyInfo, type Measure, type TimeSig } from './music';

export interface ScoreMeta {
  title: string;
  instrumentName: string;
  midiProgram: number; // 0-based
  bpm: number;
  key: KeyInfo;
  time: TimeSig;
  strings: number[]; // top line first
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function pitchXml(midi: number, key: KeyInfo): string {
  const p = spell(midi, key);
  return `<pitch><step>${p.step}</step>${p.alter ? `<alter>${p.alter}</alter>` : ''}<octave>${p.octave}</octave></pitch>`;
}

function tuningXml(midi: number, line: number, key: KeyInfo): string {
  const p = spell(midi, key);
  return `<staff-tuning line="${line}"><tuning-step>${p.step}</tuning-step>${
    p.alter ? `<tuning-alter>${p.alter}</tuning-alter>` : ''
  }<tuning-octave>${p.octave}</tuning-octave></staff-tuning>`;
}

export function buildMusicXml(measures: Measure[], meta: ScoreMeta): string {
  const n = meta.strings.length;
  const out: string[] = [];
  out.push(`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="4.0">
  <work><work-title>${esc(meta.title)}</work-title></work>
  <identification>
    <encoding><software>TabScribe</software><encoding-date>${new Date().toISOString().slice(0, 10)}</encoding-date></encoding>
  </identification>
  <part-list>
    <score-part id="P1">
      <part-name>${esc(meta.instrumentName)}</part-name>
      <score-instrument id="P1-I1"><instrument-name>${esc(meta.instrumentName)}</instrument-name></score-instrument>
      <midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>${meta.midiProgram + 1}</midi-program></midi-instrument>
    </score-part>
  </part-list>
  <part id="P1">`);

  measures.forEach((m, mi) => {
    out.push(`    <measure number="${mi + 1}">`);
    if (mi === 0) {
      out.push(`      <attributes>
        <divisions>${DIV}</divisions>
        <key><fifths>${meta.key.fifths}</fifths><mode>${meta.key.mode}</mode></key>
        <time><beats>${meta.time.num}</beats><beat-type>${meta.time.den}</beat-type></time>
        <staves>2</staves>
        <clef number="1"><sign>G</sign><line>2</line><clef-octave-change>-1</clef-octave-change></clef>
        <clef number="2"><sign>TAB</sign><line>5</line></clef>
        <staff-details number="2"><staff-lines>${n}</staff-lines>${meta.strings
          .map((s, i) => tuningXml(s, n - i, meta.key))
          .join('')}</staff-details>
      </attributes>
      <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${meta.bpm}</per-minute></metronome></direction-type><staff>1</staff><sound tempo="${meta.bpm}"/></direction>`);
    }
    const total = m.events.reduce((a, e) => a + e.duration, 0);
    for (const staff of [1, 2]) {
      if (staff === 2) out.push(`      <backup><duration>${total}</duration></backup>`);
      const voice = staff === 1 ? 1 : 5;
      for (const e of m.events) {
        const common = `<voice>${voice}</voice>`;
        if (!e.notes) {
          const rest = e.wholeMeasureRest ? '<rest measure="yes"/>' : '<rest/>';
          const type = e.wholeMeasureRest ? '' : `<type>${e.type}</type>${'<dot/>'.repeat(e.dots)}`;
          out.push(`      <note>${rest}<duration>${e.duration}</duration>${common}${type}<staff>${staff}</staff></note>`);
          continue;
        }
        const notes = [...e.notes].sort((a, b) => a.pitch - b.pitch);
        notes.forEach((nt, i) => {
          const ties = (nt.tieStop ? '<tie type="stop"/>' : '') + (nt.tieStart ? '<tie type="start"/>' : '');
          const tied = (nt.tieStop ? '<tied type="stop"/>' : '') + (nt.tieStart ? '<tied type="start"/>' : '');
          const technical = staff === 2 ? `<technical><string>${nt.string + 1}</string><fret>${nt.fret}</fret></technical>` : '';
          const notations = tied || technical ? `<notations>${tied}${technical}</notations>` : '';
          out.push(
            `      <note>${i > 0 ? '<chord/>' : ''}${pitchXml(nt.pitch, meta.key)}<duration>${e.duration}</duration>${ties}${common}<type>${e.type}</type>${'<dot/>'.repeat(e.dots)}<staff>${staff}</staff>${notations}</note>`,
          );
        });
      }
    }
    if (mi === measures.length - 1) out.push('      <barline location="right"><bar-style>light-heavy</bar-style></barline>');
    out.push('    </measure>');
  });
  out.push('  </part>\n</score-partwise>\n');
  return out.join('\n');
}
