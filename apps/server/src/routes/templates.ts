import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ProjectSettingsSchema, SaveTemplateSchema, UpdateTemplateSchema } from '@cutroom/shared';
import { audit, HttpError, parse, requireProject, requireUser, uuidParam, type Ctx } from '../http';
import { getProduction } from '../ai/production/engine';
import { requireUsableClient } from './clients';

// Production templates (spec 2026-12-10 §3c, M3b): a workspace's saved production setups. Members read; editors and the
// owner save, edit and delete. A new production copies a template's values, so editing a template never reaches a
// production made from it. A template of another workspace is a 404 everywhere, like a foreign client.

interface TemplateRow {
  id: string; workspace_id: string; name: string; scenario: string | null; approval_preset: string; client_id: string | null;
  client: { id: string; name: string } | null; settings: Record<string, unknown>; created_by: string | null; created_at: Date; updated_at: Date; role: string;
}

// $1 is always the user: only templates of their workspaces are visible.
const SELECT = `SELECT t.*, m.role, CASE WHEN c.id IS NULL THEN NULL ELSE json_build_object('id', c.id, 'name', c.name) END AS client
  FROM production_templates t JOIN workspace_members m ON m.workspace_id=t.workspace_id AND m.user_id=$1
  LEFT JOIN clients c ON c.id=t.client_id`;

async function requireTemplate(ctx: Ctx, req: FastifyRequest, need: 'read' | 'write'): Promise<TemplateRow> {
  const user = requireUser(req);
  const [t] = await ctx.db.query<TemplateRow>(`${SELECT} WHERE t.id=$2`, [user.id, uuidParam((req.params as { id: string }).id, 'template')]);
  if (!t) throw new HttpError(404, 'Template not found', 'not_found');
  if (need === 'write' && t.role === 'viewer') throw new HttpError(403, 'Read-only access', 'forbidden');
  return t;
}

export function registerTemplateRoutes(app: FastifyInstance, ctx: Ctx) {
  const one = async (id: string, userId: string) => (await ctx.db.query<TemplateRow>(`${SELECT} WHERE t.id=$2`, [userId, id]))[0]!;

  app.get('/api/templates', async (req) => {
    const user = requireUser(req);
    return ctx.db.query<TemplateRow>(`${SELECT} ORDER BY lower(t.name), t.created_at`, [user.id]);
  });

  app.get('/api/templates/:id', async (req) => requireTemplate(ctx, req, 'read'));

  // Save a production's setup: its case only if the person picked it (a detected one stays auto-detect), its approval
  // preset, its client and its project's settings (brief fields, style, format).
  app.post('/api/productions/:pid/template', async (req) => {
    const user = requireUser(req);
    const production = await getProduction(ctx, uuidParam((req.params as { pid: string }).pid, 'production'));
    if (!production) throw new HttpError(404, 'Production not found', 'not_found');
    const project = await requireProject(ctx, req, production.project_id, 'write');
    const { name } = parse(SaveTemplateSchema, req.body);
    const picked = production.config?.intake?.selected === true;
    const [t] = await ctx.db.query<{ id: string }>(
      `INSERT INTO production_templates(workspace_id, name, scenario, approval_preset, client_id, settings, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [project.workspace_id, name, picked ? production.scenario : null, production.approval_preset, production.client_id,
        JSON.stringify(ProjectSettingsSchema.parse(project.settings ?? {})), user.id]);
    await audit(ctx, user.id, project.id, 'template.create', { templateId: t!.id, productionId: production.id });
    return one(t!.id, user.id);
  });

  app.patch('/api/templates/:id', async (req) => {
    const t = await requireTemplate(ctx, req, 'write');
    const b = parse(UpdateTemplateSchema, req.body);
    if (b.clientId) await requireUsableClient(ctx, b.clientId, t.workspace_id);
    const settings = b.settings ? ProjectSettingsSchema.parse({ ...t.settings, ...b.settings }) : t.settings;
    await ctx.db.query(
      `UPDATE production_templates SET name=$2, scenario=$3, approval_preset=$4, client_id=$5, settings=$6, updated_at=now() WHERE id=$1`,
      [t.id, b.name ?? t.name, b.scenario === undefined ? t.scenario : b.scenario, b.approvalPreset ?? t.approval_preset,
        b.clientId === undefined ? t.client_id : b.clientId, JSON.stringify(settings)]);
    await audit(ctx, req.user!.id, null, 'template.update', { templateId: t.id, fields: Object.keys(b) });
    return one(t.id, req.user!.id);
  });

  app.delete('/api/templates/:id', async (req) => {
    const t = await requireTemplate(ctx, req, 'write');
    await ctx.db.query('DELETE FROM production_templates WHERE id=$1', [t.id]);
    await audit(ctx, req.user!.id, null, 'template.delete', { templateId: t.id });
    return { ok: true };
  });
}
