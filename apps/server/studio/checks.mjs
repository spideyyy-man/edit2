// Shared deterministic checks for the film crew (EDIT2 film-crew spec §5.4). Plain JS, no imports outside node:,
// because the same file is copied into each worker's job folder and also imported by the server.
// Every check returns { ok, problems }; each problem is a plain sentence naming the item, since it becomes a critique.
// The inputs are worker-written files, so malformed data (missing arrays, NaN, wrong types) is a problem, never a pass or a throw.

const EPS = 1e-9;
const res = (problems) => ({ ok: problems.length === 0, problems });
const s2 = (n) => n.toFixed(2);
const num = (n) => typeof n === 'number' && Number.isFinite(n);
const isObj = (o) => typeof o === 'object' && o !== null;
const label = (o, i) => (isObj(o) && o.id !== undefined ? String(o.id) : `#${i}`);
const q = (v) => (typeof v === 'string' ? v : '(no text)');
/** Problems for a missing or wrong-typed top-level piece; `what` is a plain description like "the timeline's hits". */
const needArray = (a, what, problems) => (Array.isArray(a) ? true : (problems.push(`${what} are missing or not a list.`), false));
/** The film's frame length, or null with a problem when tl.fps is unusable. */
function frameOf(tl, problems) {
  if (isObj(tl) && num(tl.fps) && tl.fps > 0) return 1 / tl.fps;
  problems.push('The timeline fps is missing or not a positive number.');
  return null;
}

/** Every section's beats as film times. */
export function beatTimes(tl) {
  const out = [];
  for (const sec of tl.sections) for (let k = 0; k < sec.beats; k++) out.push(sec.t + (k * 60) / (sec.bpm ?? tl.bpm));
  return out;
}

export function cueCheck(tl, words) {
  const problems = [];
  const frame = frameOf(tl, problems);
  const okTl = [needArray(tl?.lines, 'The timeline lines', problems), needArray(tl?.hits, 'The timeline hits', problems), needArray(tl?.sections, 'The timeline sections', problems)].every(Boolean);
  const okWords = needArray(words?.lines, 'The voiced word lines', problems);
  if (frame === null || !okTl || !okWords) return res(problems);

  const beats = [];
  tl.sections.forEach((sec, i) => {
    const bpm = isObj(sec) && sec.bpm !== undefined ? sec.bpm : tl.bpm;
    if (!isObj(sec) || !num(sec.t) || !num(sec.beats) || !num(bpm) || bpm <= 0) { problems.push(`Section ${label(sec, i)} has no usable start, beat count or bpm.`); return; }
    for (let k = 0; k < sec.beats; k++) beats.push(sec.t + (k * 60) / bpm);
  });
  const wordTime = new Map();
  for (const wl of words.lines) {
    const line = tl.lines[wl?.line];
    if (!line) { problems.push(`Line ${wl?.line} has voiced words but no entry in the timeline.`); continue; }
    if (!num(line.start) || !num(line.end) || !num(wl.durationSec) || !Array.isArray(wl.words)) { problems.push(`Line ${wl.line} has a missing or non-numeric time or word list.`); continue; }
    if (line.scene !== wl.scene) problems.push(`Line ${wl.line} is voiced for scene ${wl.scene} but the timeline puts it in scene ${line.scene}.`);
    for (const w of wl.words) if (isObj(w)) wordTime.set(w.id, line.start + w.start);
    if (!(Math.abs(line.end - line.start - wl.durationSec) <= 0.02 + EPS)) problems.push(`Line ${wl.line} lasts ${s2(line.end - line.start)} s but its voice is ${s2(wl.durationSec)} s.`);
  }
  if (tl.lines.length !== words.lines.length) problems.push(`The timeline has ${tl.lines.length} line(s) but ${words.lines.length} were voiced; give each voiced line exactly one timeline line.`);
  const lines = tl.lines.filter((l) => isObj(l) && num(l.start) && num(l.end));
  if (lines.length !== tl.lines.length) problems.push('Some timeline lines have a missing or non-numeric start or end.');
  lines.sort((a, b) => a.start - b.start);
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].start < lines[i - 1].end - EPS) problems.push(`Lines at ${s2(lines[i - 1].start)} s and ${s2(lines[i].start)} s overlap.`);
  }
  const last = lines[lines.length - 1];
  if (!num(tl.durationSec)) problems.push('The timeline durationSec is missing or not a number.');
  else if (last && tl.durationSec < last.end - EPS) problems.push(`The film is ${s2(tl.durationSec)} s long but its last line ends at ${s2(last.end)} s.`);
  tl.hits.forEach((h, i) => {
    const id = label(h, i);
    if (!isObj(h) || !num(h.t)) { problems.push(`Hit ${id} has no usable time.`); return; }
    if (h.kind === 'word') {
      const wt = wordTime.get(h.word);
      if (!num(wt)) problems.push(`Hit ${id} names word ${h.word ?? '(none)'}, which is not in the voiced words.`);
      else if (!(Math.abs(h.t - wt) <= frame + EPS)) problems.push(`Hit ${id} is ${s2(Math.abs(h.t - wt))} s off word ${h.word}, which is spoken at ${s2(wt)} s.`);
    } else if (!beats.length) {
      problems.push(`Hit ${id} has no beat to land on.`);
    } else {
      const off = Math.min(...beats.map((b) => Math.abs(h.t - b)));
      if (!(off <= frame + EPS)) problems.push(`Hit ${id} is ${s2(off)} s off the nearest beat`);
    }
  });
  return res(problems);
}

export function textHolds(file) {
  const problems = [];
  if (!needArray(file?.cues, 'The cues', problems)) return res(problems);
  file.cues.forEach((c, i) => {
    const name = `${c?.kind === 'caption' ? 'Caption' : c?.kind === 'title' ? 'Title' : 'Cue'} "${q(c?.text)}"`;
    if (!isObj(c) || typeof c.text !== 'string' || !num(c.t0) || !num(c.t1)) { problems.push(`${name} (${label(c, i)}) has no text or no usable open and close times.`); return; }
    if (c.kind === 'caption') {
      if (!num(c.wordStart) || !num(c.wordEnd)) { problems.push(`${name} has no wordStart or wordEnd, so it cannot be checked against its words.`); return; }
      if (!(c.t0 <= c.wordStart + EPS)) problems.push(`${name} opens at ${s2(c.t0)} s, after its first word at ${s2(c.wordStart)} s.`);
      if (!(c.t1 >= c.wordEnd - EPS)) problems.push(`${name} closes at ${s2(c.t1)} s, before its last word ends at ${s2(c.wordEnd)} s.`);
    } else if (c.kind === 'title') {
      const need = Math.max(1.5, c.text.replace(/\s/g, '').length / 15 + 1.5);
      if (!(c.t1 - c.t0 >= need - EPS)) problems.push(`${name} is held ${s2(c.t1 - c.t0)} s but needs ${s2(need)} s.`);
    } else {
      problems.push(`${name} (${label(c, i)}) has kind ${String(c.kind)}, which is neither caption nor title.`);
    }
  });
  return res(problems);
}

export function transitionGrammar(seams) {
  const problems = [];
  if (!needArray(seams, 'The seams', problems)) return res(problems);
  seams.forEach((s, i) => {
    if (!isObj(s) || typeof s.kind !== 'string' || !num(s.at)) { problems.push(`Seam #${i} has no kind or no usable time.`); return; }
    if (s.kind === 'crossfade') problems.push(`Seam after scene ${s.after} at ${s2(s.at)} s is a crossfade, which is not allowed between scenes.`);
  });
  if (seams.length >= 4) {
    const kinds = new Set(seams.map((s) => s?.kind));
    if (kinds.size < 3 || kinds.size > 5) problems.push(`The ${seams.length} seams use ${kinds.size} distinct kind(s); use 3 to 5.`);
    const cuts = seams.filter((s) => s?.kind === 'cut').length;
    if (cuts > seams.length / 3 + EPS) problems.push(`${cuts} of ${seams.length} seams are hard cuts; at most a third may be.`);
  }
  return res(problems);
}

export function captionBand(boxes, width, height) {
  const problems = [];
  if (!num(width) || !num(height) || !(width > 0) || !(height > 0)) problems.push('The film width and height are missing or not positive numbers.');
  if (!needArray(boxes, 'The text boxes', problems) || problems.length) return res(problems);
  const limit = 0.82 * height;
  boxes.forEach((b, i) => {
    const box = b?.box;
    if (!Array.isArray(box) || box.length !== 4 || !box.every(num)) { problems.push(`Text "${q(b?.text)}" (#${i}) has no usable box of four numbers [x, y, w, h].`); return; }
    const bottom = box[1] + box[3];
    if (!(bottom <= limit + EPS)) problems.push(`Text "${q(b.text)}" ends at y=${s2(bottom)}, below the caption band that starts at y=${s2(limit)} on a ${width}x${height} film.`);
  });
  return res(problems);
}

export function sceneHits(events, tl, scene) {
  const problems = [];
  const frame = frameOf(tl, problems);
  const okHits = needArray(tl?.hits, 'The timeline hits', problems);
  const okEvents = needArray(events, 'The scene events', problems);
  if (frame === null || !okHits || !okEvents) return res(problems);
  const times = [];
  events.forEach((e, i) => (isObj(e) && num(e.t) ? times.push(e.t) : problems.push(`Scene event ${i} (${q(e?.what)}) has no usable time.`)));
  for (const h of tl.hits) {
    if (!isObj(h) || h.scene !== scene || (h.kind !== 'accent' && h.kind !== 'reveal')) continue;
    if (!times.some((t) => Math.abs(t - h.t) <= frame + EPS)) problems.push(`Scene ${scene} has no event within one frame of ${h.kind} hit ${h.id} at ${num(h.t) ? s2(h.t) : '(no time)'} s.`);
  }
  return res(problems);
}

/** Frames an event may be off the word it expresses. */
const WORD_FRAMES = 2;
/** How far (s) a small word may be from the event it rides on. */
const RIDE_SEC = 0.6;
/** How often one description may repeat before the words are only being ticked off. */
const SAME_MOVE_MAX = 3;
/** A word that has to be shown itself; shorter ones ("the", "of", "a") may ride along with it. A figure always counts. */
const strong = (text) => /\p{N}/u.test(text) || (String(text).match(/[\p{L}\p{M}]/gu) ?? []).length > 3;

/** The voiced words a scene that runs from `start` to `end` has to show, in film time. By time, not by line: a line may run on over a cut. */
export function sceneWords(tl, words, start, end) {
  const slack = WORD_FRAMES / tl.fps;
  return words.lines.flatMap((wl) => wl.words.map((w) => ({ id: w.id, text: w.text, t: tl.lines[wl.line].start + w.start, strong: strong(w.text) })))
    .filter((w) => w.t >= start - slack - EPS && w.t < end - slack - EPS)
    .sort((a, b) => a.t - b.t);
}

/** Every voiced word of the scene is expressed by an event that lands on it: `words` names the ids, and at most one of them is a strong word. */
export function wordHooks(events, tl, words, start, end) {
  const problems = [];
  const frame = frameOf(tl, problems);
  if (frame === null || !needArray(events, 'The scene events', problems)) return res(problems);
  let spoken;
  try { spoken = sceneWords(tl, words, start, end); } catch { return res(['The voiced words or the timeline lines are missing or malformed.']); }
  const byId = new Map(spoken.map((w) => [w.id, w]));
  const shown = new Set();
  const moves = new Map();
  events.forEach((e, i) => {
    if (!isObj(e) || !Array.isArray(e.words) || !e.words.length) return;
    const own = e.words.map((id) => byId.get(id)).filter(Boolean);
    const names = own.map((w) => `"${w.text}"`).join(' ');
    if (own.length !== e.words.length) problems.push(`Event ${i} (${q(e.what)}) names words that are not spoken in this scene: ${e.words.filter((id) => !byId.has(id)).join(', ')}.`);
    if (!own.length) return;
    if (typeof e.what !== 'string' || !e.what.trim()) problems.push(`Event ${i} for ${names} does not say what the viewer sees.`);
    else { const k = e.what.trim().toLowerCase(); moves.set(k, (moves.get(k) ?? 0) + 1); }
    const lead = own.filter((w) => w.strong);
    if (lead.length > 1) problems.push(`Event ${i} covers ${lead.map((w) => `"${w.text}"`).join(' and ')}; give each its own event.`);
    const land = lead.length ? lead : own;
    if (!num(e.t) || !land.some((w) => Math.abs(e.t - w.t) <= WORD_FRAMES * frame + EPS)) problems.push(`Event ${i} for ${names} is at ${num(e.t) ? s2(e.t) : '(no time)'} s but "${land[0].text}" is spoken at ${s2(land[0].t)} s.`);
    const far = num(e.t) ? own.filter((w) => !w.strong && Math.abs(e.t - w.t) > RIDE_SEC + EPS) : [];
    if (far.length) problems.push(`Event ${i} is too far from ${far.map((w) => `"${w.text}" (${w.id}, ${s2(w.t)} s)`).join(', ')} to show it; give what is said there an event of its own.`);
    own.forEach((w) => shown.add(w.id));
  });
  const missed = spoken.filter((w) => !shown.has(w.id));
  if (missed.length) problems.push(`These spoken words have no event of their own on screen: ${missed.map((w) => `"${w.text}" (${w.id}, ${s2(w.t)} s)`).join(', ')}. Show each one as it is said.`);
  for (const [what, n] of moves) if (n > SAME_MOVE_MAX) problems.push(`${n} words get the same move ("${what}"); show what each word means.`);
  return res(problems);
}

export function soundTable(sound, tl) {
  const problems = [];
  const okRows = needArray(sound?.rows, 'The sound rows', problems);
  const okHits = needArray(tl?.hits, 'The timeline hits', problems);
  const okSil = needArray(tl?.silences, 'The timeline silences', problems);
  if (!okRows || !okHits || !okSil) return res(problems);
  const silent = sound.rows.filter((r) => r?.layer === 'silence').length;
  if (silent < 2 && tl.silences.length < 2) problems.push(`The sound table has ${silent} silence row(s) and the timeline ${tl.silences.length} silence(s); at least two are needed.`);
  const cuts = tl.hits.filter((h) => h?.kind === 'cut' && num(h.t)).map((h) => h.t);
  let linked = 0;
  sound.rows.forEach((r, i) => {
    const id = label(r, i);
    if (!isObj(r) || !num(r.t) || !num(r.dur)) { problems.push(`Row ${id} has no usable start time or duration.`); return; }
    if (r.source !== 'none' && !r.file) problems.push(`Row ${id} has source ${r.source} but no file.`);
    if (r.link === undefined) return;
    if (r.link !== 'J' && r.link !== 'L') { problems.push(`Row ${id} has link ${String(r.link)}, which is neither J nor L.`); return; }
    const ok = r.link === 'J'
      ? cuts.some((c) => c - 0.5 <= r.t + EPS && r.t < c)
      : cuts.some((c) => r.t < c && c < r.t + r.dur && r.t + r.dur <= c + 0.5 + EPS);
    if (ok) linked++;
    else problems.push(`Row ${id} is linked ${r.link} but is not within 0.5 s ${r.link === 'J' ? 'before' : 'after'} a cut.`);
  });
  if (linked < 2) problems.push(`Only ${linked} sound row(s) are linked to a cut; at least two are needed.`);
  return res(problems);
}
