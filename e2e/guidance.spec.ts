import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

// What the app tells someone who has just arrived, or whose film has stopped: every screen names the next step.
// Claude's state and the production are stand-ins, so no crew runs and no Claude usage is spent.

const SHOTS = process.env.E2E_ARTIFACT_DIR || path.join(process.cwd(), 'e2e-artifacts');
const PID = '00000000-0000-4000-8000-0000000091de';
const CONNECT = 'Connect your Claude in Settings, under "Your Claude", then run this again.';

async function shoot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(SHOTS, `guidance-${name}.png`), fullPage: true });
}

const stage = (seq: number, stage_key: string, title: string, status: string, more: object = {}) => ({
  id: `00000000-0000-4000-8000-0000000091${String(seq).padStart(2, '0')}`, stage_key, seq, title, kind: 'creative', status,
  requires_approval: true, depends_on: [] as string[], outputs: null, reasoning: '', feedback: null, error: null, version: 0, stale: false,
  approval_mode: 'decide', needs_review: false, mode_locked: false, ...more,
});

test('a new account and a stopped film both say what to do next, at 1440x900 and 375x812', async ({ page }) => {
  let claude = { available: false, reason: CONNECT };
  await page.route('**/api/providers', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), claude } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'No account? Create one' }).click();
  await page.getByLabel('Email').fill('e2e-guidance@example.com');
  await page.getByLabel('Password').fill('a-long-test-password');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Start here' })).toBeVisible(); // leaving sooner would cancel the sign-up

  const now = new Date().toISOString();
  const stages = [
    stage(1, 'concept', 'Concept', 'FAILED', { version: 1, error: "This production runs on its creator's Claude, which is not connected." }),
    stage(2, 'script', 'Script', 'NOT_STARTED', { depends_on: ['concept'] }),
    stage(3, 'voiceover', 'Voiceover', 'SKIPPED', { version: 1 }), stage(4, 'captions', 'Captions', 'SKIPPED'),
    stage(5, 'export', 'Export', 'FAILED', { version: 1, error: 'Cancelled.' }),
  ];
  const production = { id: PID, title: 'Stopped film', scenario: 'idea_only', status: 'active', pause_reason: null, resume_at: null, config: { engine: 'crew' }, inputs: {},
    current_stage: 'concept', project_id: '00000000-0000-4000-8000-0000000091aa', created_at: now, updated_at: now, approval_preset: 'approval' };
  let down = false;
  await page.route(`**/api/productions/${PID}`, (route) => (down ? route.fulfill({ status: 400, json: { error: 'No answer' } })
    : route.fulfill({ json: { production, client: null, workspaceId: null, stages, reviewCount: 0, events: [], producedAssets: [], approvals: [], capabilities: [] } })));
  const refused = 'Claude Code on this computer refused the request: Not logged in.';
  await page.route(`**/api/productions/${PID}/stages/concept/run`, (route) => route.fulfill({ status: 409, json: { error: refused, code: 'claude_refused' } }));
  await page.route(`**/api/projects/${production.project_id}/exports`, (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/productions/${PID}/review`, (route) => route.fulfill({ json: { finalExportId: null, delivered: null, links: [] } }));

  for (const [w, h, size] of [[1440, 900, 'desktop'], [375, 812, 'phone']] as const) {
    const fits = async (what: string) => expect(await page.evaluate(() => document.documentElement.scrollWidth), what).toBeLessThanOrEqual(w);
    await page.setViewportSize({ width: w, height: h });

    // ---- a new account ----
    claude = { available: false, reason: CONNECT };
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Start here' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Connect your Claude' })).toHaveAttribute('href', '/settings');
    await shoot(page, `start-${size}`);
    await fits('the first screen fits');
    await page.getByRole('link', { name: 'Make a film with Claude' }).click();
    await expect(page.getByRole('link', { name: 'Connect your Claude' })).toBeVisible();
    await page.getByLabel(/Idea \/ brief/).fill('Why coffee tastes better fresh');
    const start = page.getByRole('button', { name: 'Start production' });
    await expect(start).toBeDisabled();
    await expect(start).toHaveAccessibleDescription(/Connect your Claude/);
    await shoot(page, `new-${size}`);
    await fits('the new production page fits');
    // The idea is still there after connecting Claude and coming back.
    claude = { available: true, reason: 'ready' };
    await page.goto('/ai/new');
    await expect(page.getByLabel(/Idea \/ brief/)).toHaveValue('Why coffee tastes better fresh');
    await expect(start).toBeEnabled();

    // ---- a film that stopped ----
    production.status = 'active';
    await page.goto(`/ai/${PID}`);
    await expect(page.getByRole('heading', { name: 'Concept' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Connect Claude in Settings' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Run stage again' })).toBeVisible();
    await shoot(page, `failed-${size}`);
    await fits('the stopped film fits');
    // Claude refuses the sign-in: the message carries the way to fix it.
    await page.getByRole('button', { name: 'Run stage again' }).click();
    await expect(page.getByRole('alert').filter({ hasText: refused }).getByRole('link', { name: 'Open Your Claude in Settings' })).toBeVisible();
    const open = (title: string) => page.getByRole('navigation', { name: 'Production stages' }).getByRole('button', { name: new RegExp(`^${title}`) }).click();
    const run = page.getByRole('button', { name: /^Run stage/ });
    await open('Script');
    await expect(page.getByText('Starts after Concept.')).toBeVisible();
    await expect(run).toHaveCount(0);
    await open('Voiceover'); // ran and had nothing to do: can run again
    await expect(run).toBeVisible();
    await open('Captions'); // left out by the plan: cannot
    await expect(page.getByText('This film does not need this stage.')).toBeVisible();
    await expect(run).toHaveCount(0);
    await open('Export'); // stopped by a person: no error, and it can run again
    await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
    await expect(run).toBeVisible();

    production.status = 'cancelled';
    await page.goto(`/ai/${PID}`);
    await expect(page.getByRole('button', { name: 'Carry on with this film' })).toBeVisible();
    production.status = 'active';
  }

  // A page that cannot load offers another try, and it works.
  down = true;
  await page.goto(`/ai/${PID}`);
  await expect(page.getByRole('heading', { name: 'This page could not be loaded' })).toBeVisible();
  down = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { name: 'Concept' })).toBeVisible();
});
