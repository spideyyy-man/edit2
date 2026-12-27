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

/** Picks a stage: from the rail on a wide screen, from the list behind the current stage on a small one. */
async function openStage(page: Page, title: string) {
  const nav = page.getByRole('navigation', { name: 'Production stages' });
  await nav.waitFor();
  const list = nav.getByRole('button', { expanded: false });
  if (await list.isVisible()) await list.click();
  await nav.getByRole('button', { name: new RegExp(`^${title}`) }).click();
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
    const open = (title: string) => openStage(page, title);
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
    await expect(page.getByRole('main').getByText('Cancelled', { exact: true })).toBeVisible();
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
  await page.unrouteAll({ behavior: 'ignoreErrors' }); // a provider check still in flight must not fail the finished test
});

test('on a phone: steps have names, big actions ask first, and a finished film stays when a later render fails', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const fits = async (what: string) => expect(await page.evaluate(() => document.documentElement.scrollWidth), what).toBeLessThanOrEqual(375);
  await page.goto('/');
  await page.getByRole('button', { name: 'Forgot your password?' }).click();
  await expect(page.getByLabel('Code')).toBeVisible();
  await shoot(page, 'reset-phone');
  await fits('the reset form fits');
  await page.getByRole('button', { name: 'Back to sign in' }).click();
  await page.getByRole('button', { name: 'No account? Create one' }).click();
  await page.getByLabel('Email').fill('e2e-guidance-phone@example.com');
  await page.getByLabel('Password').fill('a-long-test-password');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Start here' })).toBeVisible();
  const made = await page.request.post('/api/projects', { data: { name: 'Phone checks' }, headers: { 'x-requested-with': 'cutroom' } });
  expect(made.ok()).toBe(true);
  const projectId = ((await made.json()) as { id: string }).id;

  // ---- the editor: Brief and Export ----
  await page.goto(`/p/${projectId}/brief`);
  const steps = page.getByRole('navigation', { name: 'Editing stages' });
  const name = page.getByLabel('Name', { exact: true });
  await expect(name).toHaveValue('Phone checks');
  await name.fill('Phone checks, renamed');
  await expect(page.getByText('Unsaved changes')).toBeVisible();
  await shoot(page, 'brief-phone');
  await fits('the brief fits');
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(name).toHaveValue('Phone checks');

  const eid = (n: number) => `00000000-0000-4000-8000-0000000092e${n}`;
  const at = new Date().toISOString();
  const row = (n: number, status: string, more: object = {}) => ({ id: eid(n), settings: { resolution: '1080p', quality: 'standard' }, timeline_revision: 1, status, size: 1000, probe: null,
    error: null, qc: null, created_at: at, finished_at: at, job_id: eid(n + 4), progress: null, ...more });
  let rows = [row(1, 'failed', { error: 'The disk is full.' }),
    row(2, 'succeeded', { qc: { checks: [{ id: 'decodable', ok: true, detail: 'h264/aac' }, { id: 'loudness', ok: true, warn: true, detail: '-20 LUFS' }], warnings: [] } })];
  await page.route(`**/api/projects/${projectId}/exports`, (route) => route.fulfill({ json: rows }));
  let refuse = true;
  await page.route('**/api/exports/*', (route) => {
    if (refuse) return route.fulfill({ status: 409, json: { error: 'A review link still shows this export. Withdraw the link first.' } });
    rows = rows.filter((r) => !route.request().url().endsWith(r.id));
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/exports/*/file*', (route) => route.fulfill({ status: 404, json: { error: 'No file' } }));
  await steps.getByRole('button', { expanded: false }).click();
  await shoot(page, 'steps-phone');
  await steps.getByRole('button', { name: /^Export/ }).click();
  await expect(page).toHaveURL(/\/export$/);
  await expect(page.getByText('Plays from start to end: yes')).toBeVisible();
  await expect(page.getByText('Right loudness: have a look')).toBeVisible();
  await shoot(page, 'export-phone');
  await fits('the export page fits');
  const remove = page.getByRole('button', { name: 'Delete', exact: true });
  await remove.last().click();
  const sure = page.getByRole('dialog', { name: 'Delete this film file?' });
  await expect(sure.getByRole('button', { name: 'Keep it' })).toBeFocused(); // the safe button
  await shoot(page, 'confirm-phone');
  await page.keyboard.press('Escape');
  await expect(sure).toBeHidden();
  await expect(remove.last()).toBeFocused();
  await expect(remove).toHaveCount(2);
  await remove.last().click();
  await sure.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('Withdraw the link first.')).toBeVisible();
  await expect(remove).toHaveCount(2);

  // ---- the film page ----
  const title = 'A film with quite a long name that a phone has to show in full';
  const stages = [stage(1, 'concept', 'Concept', 'APPROVED', { version: 1 }), stage(2, 'edit', 'Edit', 'APPROVED', { version: 1 }), stage(3, 'export', 'Export', 'FAILED', { version: 2, error: 'The disk is full.' })];
  const production = { id: PID, title, scenario: 'idea_only', status: 'completed', pause_reason: null, resume_at: null, config: { engine: 'crew' }, inputs: {},
    current_stage: null, project_id: projectId, created_at: at, updated_at: at, approval_preset: 'approval' };
  await page.route(`**/api/productions/${PID}`, (route) => route.fulfill({ json: { production, client: null, workspaceId: null, stages, reviewCount: 0, events: [], producedAssets: [], approvals: [], capabilities: [] } }));
  await page.route(`**/api/productions/${PID}/review`, (route) => route.fulfill({ json: { finalExportId: null, delivered: null, links: [] } }));
  await page.goto(`/ai/${PID}`);
  await expect(page.getByLabel('The finished film')).toBeVisible();
  await expect(page.getByText('The last film that was finished:')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Render again' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Download MP4' })).toHaveAttribute('href', new RegExp(eid(2)));
  await expect(page.getByRole('link', { name: /^Open in editor/ })).toBeVisible();
  await expect(page).toHaveTitle(new RegExp(`^${title}`));
  await shoot(page, 'film-failed-render-phone');
  await fits('the film page fits');

  // Deleting works once nothing needs the file; the film that waits for a person says so in the tab.
  refuse = false;
  production.status = 'active';
  stages[1] = stage(2, 'edit', 'Edit', 'AWAITING_APPROVAL', { version: 1 });
  await page.goto(`/ai/${PID}`);
  await expect(page).toHaveTitle(new RegExp(`^Needs you: ${title}`));
  const shown = page.getByText(title, { exact: true }).filter({ visible: true });
  await expect(shown).toHaveCount(1);
  expect(await shown.evaluate((el) => el.scrollWidth <= el.clientWidth), 'the title is not cut off').toBe(true);
  await openStage(page, 'Concept');
  await expect(page.getByRole('heading', { name: 'Concept' })).toBeVisible();
  await page.getByRole('button', { name: 'Next step' }).click();
  await expect(page.getByRole('heading', { name: 'Edit', exact: true })).toBeVisible();
  await shoot(page, 'stage-phone');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Keep going' })).toBeFocused();
  await page.getByRole('button', { name: 'Keep going' }).click();

  await page.goto(`/p/${projectId}/export`);
  await remove.last().click();
  await sure.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(remove).toHaveCount(1);
});
