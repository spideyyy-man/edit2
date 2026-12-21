import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ProductionScenarioSchema, ProjectSettingsSchema } from '@cutroom/shared';
import { HttpError, parse, requireProject, requireUser, type Ctx } from '../http';
import { providersFor, type Providers } from '../providers';
import { classifyIntake, type AssetSummary } from '../ai/intake';
import { proposeConcept } from '../ai/creative';
import { assetSummaries as buildSummaries, projectAssets } from '../ai/production/stages';

type P = { id: string };

/** One summary builder for intake preview and production creation, so both see the same facts. */
async function assetSummaries(ctx: Ctx, projectId: string): Promise<AssetSummary[]> {
  return buildSummaries(await projectAssets(ctx, projectId));
}

/**
 * AI Production endpoints for EDIT2:
 *   - project intake: identify which of the four scenarios applies and the adapted stage plan;
 *   - creative concept: a local-Claude-generated concept/script/storyboard;
 *   - claude status/verify: diagnostics for the local Claude Code integration.
 * All reasoning runs through the LOCAL Claude Code CLI (no API key); results degrade honestly.
 */
export function registerAiRoutes(app: FastifyInstance, ctx: Ctx, providers: Providers) {
  app.get('/api/claude/status', async (req) => (await providersFor(providers, requireUser(req).id)).status.claude);

  // Runs a controlled, side-effect-free task against the local CLI to confirm auth. Costs a little.
  app.post('/api/claude/verify', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const mine = await providersFor(providers, requireUser(req).id);
    if (!mine.claude) return mine.status.claude;
    const s = await mine.claude.checkStatus({ probeTask: true });
    if (mine.claude === providers.claude) providers.status.claude = s; // the computer's own
    return s;
  });

  app.post('/api/projects/:id/intake', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'read');
    const body = parse(z.object({ idea: z.string().max(10_000).optional(), scenario: ProductionScenarioSchema.optional() }).default({}), req.body ?? {});
    const settings = ProjectSettingsSchema.parse(p.settings ?? {});
    const summaries = await assetSummaries(ctx, p.id);
    return classifyIntake({ assets: summaries, idea: body.idea ?? settings.brief, forceScenario: body.scenario });
  });

  app.post('/api/projects/:id/creative/concept', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const { claude, connect } = await providersFor(providers, req.user!.id);
    if (connect) throw new HttpError(409, connect, 'connect_claude');
    const settings = ProjectSettingsSchema.parse(p.settings ?? {});
    const summaries = await assetSummaries(ctx, p.id);
    const intake = classifyIntake({ assets: summaries, idea: settings.brief });

    const [tr] = await ctx.db.query<{ segments: { text: string }[] }>(
      'SELECT t.segments FROM transcripts t JOIN assets a ON a.id=t.asset_id WHERE a.project_id=$1 ORDER BY t.created_at LIMIT 1', [p.id]);
    const transcriptExcerpt = tr?.segments?.length ? tr.segments.map((s) => s.text).join(' ').slice(0, 4000) : undefined;
    const descriptions = summaries.map((s) => `${s.kind}/${s.role}, ${Math.round(s.durationSec)}s`);

    const creative = await proposeConcept(claude, {
      scenario: intake.scenario, settings, assetSummaries: descriptions, transcriptExcerpt,
    });
    return { intake, creative };
  });
}
