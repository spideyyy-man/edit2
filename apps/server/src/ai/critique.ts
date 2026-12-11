import { rethrowIfLimit, type ClaudeController } from '../claude/controller';
import { criticRubric } from './craft';
import type { CriticId } from './production/recipes';

/**
 * Specialist critics (spec 2026-12-07 §5.5). Each critic is one Claude call with a short rubric condensed
 * from a vendored specialist skill and a JSON verdict. The handler runs them after a stage's executor and
 * before the stage waits for the person; a "must" issue buys one automatic revision. A critic that fails
 * is skipped, never fatal: the person still gets the stage's output. The one exception is Claude's usage limit,
 * which every later call would hit too: it pauses the production instead.
 */

export interface CriticIssue { critic: CriticId; severity: 'must' | 'should'; note: string }
export interface Critique { critics: CriticId[]; verdict: 'pass' | 'revise'; issues: CriticIssue[]; revised: boolean; skipped: CriticId[]; costUsd: number }

const MAX_SUMMARY = 6000;
const line = (v: unknown, n = 300) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** The part of a stage's output a critic judges, as compact text (at most 6,000 characters). */
export function summarizeForCritic(stageKey: string, outputs: Record<string, any>, brief: string): string {
  const scenes: any[] = Array.isArray(outputs.scenes) ? outputs.scenes : [];
  const head = [`BRIEF: ${line(brief, 2000)}`];
  let rows: string[];
  if (stageKey === 'concept') {
    const a = outputs.analysis ?? {};
    const d = outputs.direction ?? {};
    head.push(
      `MODE: ${line(outputs.mode) || 'unset'}`,
      `CONCEPT: ${line(outputs.concept, 500)}`,
      `ANALYSIS: message=${line(a.message)}; audience=${line(a.audience)}; objective=${line(a.objective)}; emotion=${line(a.emotion)}; avoidClaims=${line((a.avoidClaims ?? []).join(' | '))}`,
      `DIRECTION: preset=${line(d.preset)}; palette=${line((d.palette ?? []).join(' '))}; motion=${line(d.motionPersonality || d.motionLanguage)}; texture=${line(d.texture)}; editing=${line(d.editingLanguage)}`,
      'SHOTS:');
    rows = scenes.map((s, i) => `${i + 1}. [${line(s.purpose, 40)}] ${s.durationSec ?? '?'}s ${line(s.render, 20)}${s.kit ? `/${line(s.kit, 20)}` : ''}: "${line(s.narration)}"`);
  } else {
    head.push('SCENES:');
    rows = scenes.map((s, i) => `${i + 1}. ${s.durationSec ?? '?'}s, ${line(s.transition, 20) || 'cut'} in: "${line(s.narration)}" | ${line(s.visual)}`);
  }
  const out = [...head];
  let size = out.join('\n').length;
  for (const [i, r] of rows.entries()) {
    if (size + r.length + 1 > MAX_SUMMARY - 40) { out.push(`… ${rows.length - i} more not shown`); break; }
    out.push(r);
    size += r.length + 1;
  }
  return out.join('\n').slice(0, MAX_SUMMARY);
}

/** The critic's issues when its reply has the verdict shape, else null. */
function parseVerdict(id: CriticId, data: any): CriticIssue[] | null {
  if (!data || typeof data !== 'object' || !['pass', 'revise'].includes(data.verdict) || !Array.isArray(data.issues)) return null;
  return data.issues
    .filter((x: any) => (x?.severity === 'must' || x?.severity === 'should') && typeof x.note === 'string' && x.note.trim())
    .slice(0, 5)
    .map((x: any): CriticIssue => ({ critic: id, severity: x.severity, note: x.note.trim().slice(0, 400) }));
}

/** Runs each critic once, one after another. `onSkip` hears why a critic was skipped. */
export async function runCritics(ctl: ClaudeController | null, ids: CriticId[], input: { stageKey: string; summary: string },
  signal?: AbortSignal, onSkip?: (id: CriticId, why: string) => void): Promise<Critique> {
  const issues: CriticIssue[] = [];
  const skipped: CriticId[] = [];
  let costUsd = 0;
  for (const id of ids) {
    const skip = (why: string) => { skipped.push(id); onSkip?.(id, why); };
    if (!ctl) { skip('Claude is not available'); continue; }
    const prompt = [
      `You are the ${id} on a video production team, reviewing the ${input.stageKey} stage's output before the client sees it.`,
      'Judge it only against your rubric. Flag a rule as "must" only when it is clearly broken; give each fix as one concrete instruction.',
      '',
      criticRubric(id).body,
      '',
      `THE ${input.stageKey.toUpperCase()} TO REVIEW:`,
      input.summary,
      '',
      'Reply with the JSON verdict only.',
    ].join('\n');
    try {
      const { data, result } = await ctl.runJson(prompt, { timeoutMs: 120_000, signal });
      costUsd += result.costUsd ?? 0;
      const found = parseVerdict(id, data);
      if (!found) { skip(result.ok ? 'its reply was not a verdict' : result.text || 'the call failed'); continue; }
      issues.push(...found);
    } catch (e) {
      rethrowIfLimit(e);
      skip(e instanceof Error ? e.message : String(e));
    }
  }
  issues.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'must' ? -1 : 1));
  return { critics: ids, verdict: issues.some((i) => i.severity === 'must') ? 'revise' : 'pass', issues, revised: false, skipped, costUsd };
}
