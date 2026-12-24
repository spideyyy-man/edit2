import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { makeFixtures } from '../apps/server/test/fixtures';

// A crew film's approval screens (style frames, rhythm, scene note, edit) in the real UI, at desktop and phone widths.
// The production is a stand-in served to the page, so no crew runs and no Claude usage is spent; its style frames,
// scene pictures and film are real uploads the server streams. Screenshots go to e2e-artifacts for a look.

const fx = makeFixtures(path.join(os.tmpdir(), 'cutroom-fixtures'));
const SHOTS = process.env.E2E_ARTIFACT_DIR || path.join(process.cwd(), 'e2e-artifacts');
const PID = '00000000-0000-4000-8000-00000000c4e7';

function frames(): string[] {
  const dir = path.join(os.tmpdir(), 'cutroom-crew-frames');
  fs.mkdirSync(dir, { recursive: true });
  return [0, 1, 2].map((i) => {
    const f = path.join(dir, `style-frame-${i + 1}.png`);
    if (!fs.existsSync(f)) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=1280x720:d=3`, '-ss', String(i), '-frames:v', '1', f]);
    return f;
  });
}

function stage(seq: number, stage_key: string, title: string, status: string, outputs: unknown = null, kind: 'creative' | 'technical' = 'creative') {
  return {
    id: `00000000-0000-4000-8000-0000000000${String(seq).padStart(2, '0')}`, stage_key, seq, title, kind, status,
    requires_approval: kind === 'creative', depends_on: [], outputs, reasoning: '', feedback: null, error: null, version: 1, stale: false,
    approval_mode: 'decide', needs_review: false, mode_locked: false, // a 'decide' gate waits AWAITING_APPROVAL; needs_review is for 'review'
  };
}

/** Picks a stage: from the rail on a wide screen, from the list behind the current stage on a small one. */
async function openStage(page: Page, title: string) {
  const nav = page.getByRole('navigation', { name: 'Production stages' });
  await nav.waitFor();
  const list = nav.getByRole('button', { expanded: false });
  if (await list.isVisible()) await list.click();
  await nav.getByRole('button', { name: new RegExp(`^${title}`) }).click();
}

async function shoot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(SHOTS, `crew-${name}.png`), fullPage: true });
}

test('crew approval screens: style frames, rhythm, scene note, edit at 1440x900 and 390x844', async ({ page }) => {
  // ---- account + project + the real media the stand-in points at ----
  await page.goto('/');
  await page.getByRole('button', { name: 'No account? Create one' }).click();
  await page.getByLabel('Email').fill('e2e-crew@example.com');
  await page.getByLabel('Password').fill('a-long-test-password');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByPlaceholder('Untitled edit').fill('Crew screens');
  await page.getByRole('button', { name: 'Create and import media' }).click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]{36}\/import$/);
  const projectId = page.url().split('/')[4]!;
  await page.locator('input[type=file]').setInputFiles([...frames(), fx.broll]);
  await expect(page.getByText('Ready', { exact: true })).toHaveCount(4, { timeout: 120_000 });
  const { assets } = (await (await page.request.get(`/api/projects/${projectId}/assets`)).json()) as { assets: { id: string; kind: string }[] };
  const images = assets.filter((a) => a.kind === 'image').map((a) => a.id);
  const film = assets.find((a) => a.kind === 'video')!.id;
  expect(images).toHaveLength(3);

  // ---- the stand-in crew production, at the points a person approves ----
  // The storyboard was approved on its own in 'Show me' mode and is flagged for a look, so the top bar shows its review count.
  const storyboard = { ...stage(3, 'storyboard', 'Storyboard', 'APPROVED'), approval_mode: 'review', needs_review: true };
  const stages = [
    stage(1, 'concept', 'Concept', 'APPROVED'), stage(2, 'script', 'Script', 'APPROVED'), storyboard,
    stage(4, 'voiceover', 'Voiceover', 'APPROVED', null, 'technical'),
    stage(5, 'rhythm', 'Rhythm & score', 'AWAITING_APPROVAL', { bpm: 96, scoreSource: 'synth', reason: 'No instrument samples are installed, so the score is synthesised.' }),
    stage(6, 'design', 'Design', 'AWAITING_APPROVAL', { styleFrames: images.map((assetId) => ({ assetId })) }),
    stage(7, 'visuals', 'Visuals', 'AWAITING_APPROVAL', { items: images.map((assetId, i) => ({ sceneIndex: i, assetId, kind: 'image', provider: 'crew:scene', fallback: false })) }),
    { ...stage(8, 'edit', 'Edit', 'AWAITING_APPROVAL', { filmAssetId: film }), version: 2 }, // a second cut, so its history shows
    stage(9, 'sound', 'Sound', 'NOT_STARTED', null, 'technical'), stage(10, 'qc', 'Final check', 'NOT_STARTED', null, 'technical'),
    stage(11, 'export', 'Export', 'NOT_STARTED', null, 'technical'),
  ];
  const now = new Date().toISOString();
  const view = {
    production: { id: PID, title: 'Crew screens', scenario: 'idea_only', status: 'active', pause_reason: null, resume_at: null, config: { engine: 'crew' }, inputs: { idea: 'Why coffee tastes better fresh' },
      current_stage: 'rhythm', project_id: projectId, created_at: now, updated_at: now, approval_preset: 'approval' },
    client: null, workspaceId: null, stages, reviewCount: 1, events: [], producedAssets: [], approvals: [], capabilities: [],
  };
  await page.route(`**/api/productions/${PID}`, (route) => route.fulfill({ json: view }));
  // The edit's earlier, approved cut, for its history.
  await page.route(`**/api/productions/${PID}/stages/edit/versions`, (route) => route.fulfill({ json: {
    current: 2, versions: [
      { version: 2, approved: false, outputs: { filmAssetId: film }, reasoning: 'Second cut.', created_at: new Date().toISOString() },
      { version: 1, approved: true, outputs: { filmAssetId: film }, reasoning: 'First cut.', created_at: new Date(Date.now() - 7_200_000).toISOString() },
    ],
  } }));
  // The client review panel: one answered link and a delivery, as the team sees them.
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  await page.route(`**/api/productions/${PID}/review`, (route) => route.fulfill({ json: {
    finalExportId: '00000000-0000-4000-8000-0000000000e1',
    delivered: { to: 'Acme, via WeTransfer', note: '', at: ago(5), by: 'e2e-crew@example.com' },
    links: [{ id: '00000000-0000-4000-8000-0000000000f1', created_at: ago(90), expires_at: ago(-20000), revoked_at: null, live: true,
      decision: 'changes', decided_by: 'Dana', decision_note: 'Shorter intro, and the logo a little bigger at the end.', decided_at: ago(30) }],
  } }));

  await page.route(`**/api/productions/${PID}/stages/script/review`, (route) => route.fulfill({ json: view }));
  await page.route('**/api/media/voices', (route) => route.fulfill({ json: { available: true, selected: 'amy', voices: ['amy', 'joe'] } }));

  // Tablet and laptop widths: nothing in the middle of the top bar runs under Team, Settings or Sign out.
  for (const w of [768, 1024, 1280, 1440, 1536, 1920]) {
    await page.setViewportSize({ width: w, height: 900 });
    await page.goto(`/ai/${PID}`);
    const header = page.locator('header').first();
    await expect(header.getByRole('button', { name: /to review/ })).toBeVisible();
    const team = (await header.getByRole('link', { name: 'Team', exact: true }).boundingBox())!;
    const rights = await header.locator(':scope > div.flex-1 > *').evaluateAll((els) =>
      els.filter((e) => (e as HTMLElement).offsetParent !== null).map((e) => e.getBoundingClientRect().right));
    expect(Math.max(...rights), `top bar at ${w} px`).toBeLessThanOrEqual(team.x + 0.5);
  }

  const open = (title: string) => openStage(page, title);
  for (const [w, h, size] of [[1440, 900, 'desktop'], [390, 844, 'phone']] as const) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`/ai/${PID}`);
    // The top bar's items stay inside it (at 390 px the review count used to spill onto Team and Settings).
    const header = page.locator('header').first();
    const count = header.getByRole('button', { name: '1 to review' });
    await expect(count).toBeVisible();
    const right = (await count.boundingBox())!;
    const team = (await header.getByRole('link', { name: 'Team', exact: true }).boundingBox())!;
    expect(right.x + right.width, 'the review count overlaps Team').toBeLessThanOrEqual(team.x + 0.5);
    // Cancel is a word at both sizes: in the top bar, or beside the title under it.
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();

    await open('Rhythm');
    await expect(page.getByText('96 BPM · synthesised score')).toBeVisible();
    await page.getByText('For the person who runs EDIT2').click();
    await expect(page.getByText('npx tsx apps/server/scripts/fetch-samples.mts all')).toBeVisible();
    await shoot(page, `rhythm-${size}`);

    await open('Design');
    for (let i = 1; i <= 3; i++) await expect(page.getByRole('img', { name: `Style frame ${i} of 3` })).toBeVisible();
    await expect.poll(() => page.getByRole('img', { name: 'Style frame 1 of 3' }).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    await shoot(page, `design-${size}`);

    await open('Visuals');
    await page.getByTitle('Regenerate this scene').nth(1).click();
    const dialog = page.getByRole('dialog', { name: /Regenerate scene 2/ }); // named by its title
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(/What should change/).fill('A slower reveal, and less text on screen.');
    await shoot(page, `scene-note-${size}`);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();

    await open('Edit');
    const video = page.getByLabel('The edited film');
    await expect(video).toBeVisible();
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);
    await shoot(page, `edit-${size}`);

    await page.getByRole('button', { name: 'Earlier versions' }).click();
    await expect(page.getByText('v1', { exact: true })).toBeVisible();
    await expect(page.getByText('approved', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Show' }).click();
    await expect(page.getByLabel('The edited film')).toHaveCount(2); // the current cut and v1, side by side in the page
    await page.getByText('v1', { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, `crew-edit-history-${size}.png`) });
    await page.getByRole('button', { name: 'Hide' }).click();
    await page.getByRole('button', { name: 'Earlier versions' }).click();

    const review = page.getByText('Client review', { exact: true });
    await review.scrollIntoViewIfNeeded();
    await expect(page.getByText('changes asked by Dana')).toBeVisible();
    await expect(page.getByText(/Delivered to Acme, via WeTransfer/)).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, `crew-review-panel-${size}.png`) });

    // The client's comment goes to a stage as a change request, in the person's words.
    await page.getByRole('button', { name: 'Make this change' }).click();
    const comment = page.getByRole('dialog', { name: "Use the client's comments" });
    await expect(comment.getByLabel('What should change?')).toHaveValue('Shorter intro, and the logo a little bigger at the end.');
    await comment.getByLabel('Which stage makes the change?').selectOption('script');
    await comment.getByLabel('What should change?').fill('A shorter intro.');
    await page.screenshot({ path: path.join(SHOTS, `crew-client-comment-${size}.png`) });
    const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/api/productions/${PID}/stages/script/review`));
    await comment.getByRole('button', { name: 'Make the change' }).click();
    expect((await sent).postDataJSON()).toMatchObject({ decision: 'changes', feedback: 'A shorter intro.' });
    await expect(comment).toBeHidden();

    // The voiceover stage: a voice to pick and hear, or the person's own recording.
    await open('Voiceover');
    await page.getByRole('combobox', { name: /^Voice\b/ }).selectOption('joe');
    await expect(page.getByRole('button', { name: 'Make the voiceover with this voice' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Listen' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Use my own recording' })).toBeVisible();
    await page.getByRole('button', { name: 'Listen' }).evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await shoot(page, `voiceover-${size}`);
  }

  // A hand-edited film offers the way back to the automatic one.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route(`**/api/projects/${projectId}/automatic-film`, (route) => route.fulfill({ json: { version: { id: 'v', created_at: now, current: false } } }));
  await page.goto(`/p/${projectId}/timeline`);
  await page.getByRole('button', { name: 'Back to the automatic film' }).click();
  await expect(page.getByRole('dialog', { name: 'Go back to the automatic film?' })).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, 'back-to-automatic.png') });
});

test('item approvals: one cutaway, track and effect at a time, at 1440x900 and 390x844', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'No account? Create one' }).click();
  await page.getByLabel('Email').fill('e2e-items@example.com');
  await page.getByLabel('Password').fill('a-long-test-password');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByPlaceholder('Untitled edit').fill('Item screens');
  await page.getByRole('button', { name: 'Create and import media' }).click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]{36}\/import$/);
  const projectId = page.url().split('/')[4]!;
  await page.locator('input[type=file]').setInputFiles([fx.broll, fx.clean, frames()[0]!]);
  await expect(page.getByText('Ready', { exact: true })).toHaveCount(3, { timeout: 120_000 });
  const { assets } = (await (await page.request.get(`/api/projects/${projectId}/assets`)).json()) as { assets: { id: string; kind: string }[] };
  const [clip, sound, still] = ['video', 'audio', 'image'].map((k) => assets.find((a) => a.kind === k)!.id) as [string, string, string];
  for (const [id, role] of [[clip, 'broll'], [still, 'broll'], [sound, 'sfx']]) await page.request.patch(`/api/assets/${id}`, { data: { role }, headers: { 'x-requested-with': 'cutroom' } });

  const pid = '00000000-0000-4000-8000-00000000c4e8';
  const stages = [
    stage(1, 'roughcut', 'Rough cut', 'APPROVED'),
    stage(2, 'music', 'Music', 'APPROVED', { assetId: sound, source: 'local:score-synth', spec: { key: 'C', mode: 'major', tempo: 84, progression: ['I', 'V'], instruments: ['pad'] } }),
    stage(3, 'broll', 'B-roll', 'AWAITING_APPROVAL', { items: [
      { id: 'one', assetId: clip, atSec: 2, durationSec: 2.5, provider: 'pexels', licence: 'Pexels License', author: 'Ada', title: 'Coffee beans', line: 'It starts with the beans.', query: 'coffee beans', alternates: [{ assetId: still, provider: 'uploaded', title: 'Style frame' }] },
      { id: 'two', assetId: still, atSec: 9, durationSec: 2.5, provider: 'uploaded', title: 'A still', decision: 'removed' },
    ] }),
    stage(4, 'sound', 'Sound design', 'AWAITING_APPROVAL', { cues: [{ id: 'hit', assetId: sound, atSec: 5, durationSec: 1, kind: 'impact', label: 'SFX impact', gainDb: -6, decision: 'approved', provider: 'local:sfx-synth' }] }),
    stage(5, 'compose', 'Composition', 'NOT_STARTED', null, 'technical'),
  ];
  const now = new Date().toISOString();
  const cap = (kind: string) => ({ kind, available: true, provider: 'stand-in', source: 'real', remote: true, reason: '' });
  const view = {
    production: { id: pid, title: 'Item screens', scenario: 'video_only', status: 'active', pause_reason: null, resume_at: null, config: {}, inputs: {}, current_stage: 'broll', project_id: projectId, created_at: now, updated_at: now, approval_preset: 'approval' },
    client: null, workspaceId: null, stages, reviewCount: 0, events: [], producedAssets: [], approvals: [], capabilities: [cap('stock'), cap('music')],
  };
  await page.route(`**/api/productions/${pid}`, (route) => route.fulfill({ json: view }));
  await page.route(`**/api/productions/${pid}/review`, (route) => route.fulfill({ json: { finalExportId: null, delivered: null, links: [] } }));
  const sent: [string, unknown][] = [];
  await page.route(`**/api/productions/${pid}/stages/*/items/*`, (route) => {
    sent.push([new URL(route.request().url()).pathname.split('/stages/')[1]!, route.request().postDataJSON()]);
    return route.fulfill({ json: view });
  });
  const open = (title: string) => openStage(page, title);

  for (const [w, h, size] of [[1440, 900, 'desktop'], [390, 844, 'phone']] as const) {
    sent.length = 0;
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`/ai/${pid}`);
    await open('B-roll');
    await expect(page.getByText('1 cutaway in the film, 0 approved, 1 left out.')).toBeVisible();
    await expect(page.getByText('“It starts with the beans.”')).toBeVisible();
    await expect.poll(() => page.getByLabel('Coffee beans at 0:02.0', { exact: true }).evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);
    await shoot(page, `items-broll-${size}`);
    await page.getByRole('button', { name: /^Approve Coffee beans/ }).click();
    await page.getByRole('button', { name: /^Put back A still/ }).click();
    await page.getByRole('button', { name: /^Find another for Coffee beans/ }).click();
    const find = page.getByRole('dialog', { name: 'Find another clip' });
    await expect(find.getByLabel(/What should it show/)).toHaveValue('coffee beans');
    await find.getByLabel(/What should it show/).fill('steam from a cup');
    await find.getByRole('button', { name: 'Search' }).click();
    await page.getByRole('button', { name: /^Swap Coffee beans/ }).click();
    const swap = page.getByRole('dialog', { name: 'Swap Coffee beans' });
    await expect(swap.getByText('Earlier choices')).toBeVisible();
    await shoot(page, `items-swap-${size}`);
    await swap.getByRole('button', { name: 'Use Style frame' }).click();

    await open('Sound design');
    await shoot(page, `items-sound-${size}`);
    await page.getByRole('button', { name: /^Swap SFX impact/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'whoosh' }).click();
    await open('Music');
    await page.getByRole('button', { name: 'Another take' }).click();
    await expect.poll(() => sent).toEqual([
      ['broll/items/one', { action: 'approve' }], ['broll/items/two', { action: 'restore' }], ['broll/items/one', { action: 'redo', query: 'steam from a cup' }],
      ['broll/items/one', { action: 'swap', assetId: still }], ['sound/items/hit', { action: 'swap', effect: 'whoosh' }], ['music/items/track', { action: 'redo' }],
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), 'nothing runs off the side').toBeLessThanOrEqual(w);
  }
});

test('clips: start from a link, then approve, change, dismiss and make reels, at 1440x900 and 390x844', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'No account? Create one' }).click();
  await page.getByLabel('Email').fill('e2e-clips@example.com');
  await page.getByLabel('Password').fill('a-long-test-password');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByPlaceholder('Untitled edit').fill('Clip screens');
  await page.getByRole('button', { name: 'Create and import media' }).click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]{36}\/import$/);
  const projectId = page.url().split('/')[4]!;
  await page.locator('input[type=file]').setInputFiles([fx.video]);
  await expect(page.getByText('Ready', { exact: true })).toHaveCount(1, { timeout: 120_000 });
  const { assets } = (await (await page.request.get(`/api/projects/${projectId}/assets`)).json()) as { assets: { id: string; metadata: { duration: number } }[] };
  const asset = { id: assets[0]!.id, name: 'interview', status: 'ready', duration: assets[0]!.metadata.duration };

  const id = '00000000-0000-4000-8000-00000000c11b', reel = '00000000-0000-4000-8000-00000000c11e';
  const clip = (n: number, title: string, more: object = {}) => ({ id: `00000000-0000-4000-8000-00000000c1${n}0`, start_sec: n, end_sec: n + 4, title, hook: 'Hard part first', show_hook: true, reason: 'It opens on a claim most viewers will want to argue with.', score: 90 - n, status: 'proposed', export: null, ...more });
  const run = { id, project_id: projectId, name: 'A long talk about finishing things', source_url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', status: 'ready', method: 'claude', note: 'Chosen by local Claude Code (stand-in).', error: null, created_at: new Date().toISOString() };
  const view = { run, asset, clips: [
    clip(1, 'Why nobody finishes a project'), clip(2, 'The 40 team experiment', { status: 'approved' }),
    clip(3, 'Already made', { status: 'approved', export: { id: reel, status: 'succeeded', error: null, size: 1000, progress: 1 } }), clip(4, 'Not this one', { status: 'dismissed' }),
  ] };
  const ok = { available: true, reason: '' };
  const sent: [string, string, unknown][] = [];
  await page.route('**/api/clips', (route) => {
    if (route.request().method() === 'POST') { sent.push(['POST', '', route.request().postDataJSON()]); return route.fulfill({ status: 201, json: view }); }
    return route.fulfill({ json: { runs: [{ ...run, clips: 3, reels: 1 }], can: { youtube: ok, transcribe: ok, claude: ok } } });
  });
  await page.route('**/api/cloud-render', (route) => route.fulfill({ json: { ready: true, reason: '' } }));
  await page.route(`**/api/clips/${id}`, (route) => route.fulfill({ json: view }));
  await page.route(`**/api/clips/${id}/clips/**`, (route) => {
    sent.push([route.request().method(), new URL(route.request().url()).pathname.split('/clips/')[2]!, route.request().postDataJSON()]);
    return route.fulfill({ json: view });
  });
  await page.route(`**/api/exports/${reel}/file*`, (route) => route.fulfill({ path: fx.video, contentType: 'video/mp4' }));

  for (const [w, h, size] of [[1440, 900, 'desktop'], [390, 844, 'phone']] as const) {
    sent.length = 0;
    await page.setViewportSize({ width: w, height: h });
    await page.goto('/ai');
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Clips' }).click();
    await expect(page.getByRole('heading', { name: 'Clips', exact: true })).toBeVisible();
    await page.getByLabel(/Link to a video/).fill('https://youtu.be/aqz-KE-bpKQ');
    await expect(page.getByRole('button', { name: 'Find clips' })).toBeDisabled(); // not before the rights line is confirmed
    await page.getByLabel(/I have permission to use it/).check();
    await shoot(page, `clips-start-${size}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), 'the start page fits').toBeLessThanOrEqual(w);
    await page.getByRole('button', { name: 'Find clips' }).click();

    await expect(page).toHaveURL(new RegExp(`/clips/${id}$`));
    await expect(page.getByRole('list', { name: 'Clips' }).getByRole('listitem')).toHaveCount(3);
    // Each card shows a frame of its own moment: clip 1 starts at 1 s, clip 2 at 2 s.
    await expect.poll(() => page.getByLabel(/^Preview: /).evaluateAll((els) => (els as HTMLVideoElement[]).map((v) => (v.readyState >= 2 ? Math.round(v.currentTime) : -1)))).toEqual([1, 2]);
    await shoot(page, `clips-run-${size}`);
    await page.getByRole('button', { name: 'Approve Why nobody finishes a project' }).click();
    await page.getByRole('button', { name: 'Change Why nobody finishes a project' }).click();
    const dialog = page.getByRole('dialog', { name: 'Change this clip' });
    await dialog.getByLabel(/^End/).fill('2');
    await expect(dialog.getByRole('alert')).toContainText('between 3 and 180 seconds');
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await dialog.getByLabel(/^End/).fill('5.5');
    await shoot(page, `clips-change-${size}`);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('button', { name: 'Show 1 dismissed' }).click();
    await page.getByRole('button', { name: 'Bring back Not this one' }).click();
    await page.getByLabel('Render in the cloud').check();
    await page.getByRole('button', { name: 'Make 1 approved reel' }).click();
    const key = (n: number) => `00000000-0000-4000-8000-00000000c1${n}0`;
    await expect.poll(() => sent).toEqual([
      ['POST', '', { rights: true, url: 'https://youtu.be/aqz-KE-bpKQ' }], ['PATCH', key(1), { status: 'approved' }],
      ['PATCH', key(1), { title: 'Why nobody finishes a project', hook: 'Hard part first', showHook: true, startSec: 1, endSec: 5.5 }],
      ['PATCH', key(4), { status: 'proposed' }], ['POST', `${key(2)}/make`, { where: 'cloud' }],
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), 'nothing runs off the side').toBeLessThanOrEqual(w);
  }
});

test('the client review page: watch the film, then approve or ask for changes, at 1440x900 and 390x844', async ({ page }) => {
  const token = 'e2e-review-token-0123456789abcdef';
  let decision: object | null = null;
  await page.route(`**/api/review/${token}`, (route) => route.fulfill({ json: {
    title: 'Spring launch film', client: 'Acme', brand: 'EDIT2', expiresAt: new Date(Date.now() + 13 * 86_400_000).toISOString(),
    film: { duration: 12, width: 1280, height: 720 }, decision,
  } }));
  await page.route(`**/api/review/${token}/film`, (route) => route.fulfill({ path: fx.broll, contentType: 'video/mp4' }));
  await page.route(`**/api/review/${token}/decision`, async (route) => {
    const b = route.request().postDataJSON() as { decision: string; name: string; comment: string };
    decision = { decision: b.decision, by: b.name, note: b.comment, at: new Date().toISOString() };
    await route.fulfill({ json: { ok: true } });
  });
  for (const [w, h, size] of [[1440, 900, 'desktop'], [390, 844, 'phone']] as const) {
    decision = null;
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`/review/${token}`); // no account: the page is outside the sign-in
    await expect(page.getByRole('heading', { name: 'Spring launch film' })).toBeVisible();
    const video = page.locator('video');
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);
    await expect(page.getByRole('button', { name: 'Request changes' })).toBeDisabled(); // needs a name and a comment
    await page.getByLabel('Your name').fill('Dana');
    await page.getByLabel('Comments').fill('Shorter intro, please.');
    await shoot(page, `review-page-${size}`);
    await page.getByRole('button', { name: 'Request changes' }).click();
    await expect(page.getByText('Dana asked for changes.')).toBeVisible();
    await shoot(page, `review-page-answered-${size}`);
    const box = (await page.getByRole('button', { name: 'Approve' }).boundingBox())!;
    expect(box.x + box.width, 'Approve fits the screen').toBeLessThanOrEqual(w);
  }
});
