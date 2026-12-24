import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { makeFixtures } from '../apps/server/test/fixtures';

// The full editing journey through the real UI, verified against server state at each step.

const fx = makeFixtures(path.join(os.tmpdir(), 'cutroom-fixtures'));
const SHOTS = process.env.E2E_ARTIFACT_DIR || path.join(process.cwd(), 'e2e-artifacts');
const STAGES = ['brief', 'import', 'analysis', 'sync', 'roughcut', 'broll', 'graphics', 'captions', 'sound', 'timeline', 'qc', 'export'];

async function timeline(request: APIRequestContext, projectId: string) {
  const r = await request.get(`/api/projects/${projectId}/timeline`);
  expect(r.ok()).toBeTruthy();
  return (await r.json()) as { revision: number; data: { fps: number; tracks: { kind: string; clips: { id: string; start: number; duration: number; text?: string }[] }[] } };
}
const track = (tl: Awaited<ReturnType<typeof timeline>>, kind: string) => tl.data.tracks.find((t) => t.kind === kind)!.clips;
const saved = (page: Page) => expect(page.getByText('Saved', { exact: true })).toBeVisible();

test('editor journey: upload → sync → rough cut → captions → graphics → timeline edits → export → share', async ({ page, browser }) => {
  // ---- account + project ----
  await page.goto('/');
  await page.getByRole('button', { name: 'No account? Create one' }).click();
  await page.getByLabel('Email').fill('e2e-owner@example.com');
  await page.getByLabel('Password').fill('a-long-test-password');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByPlaceholder('Untitled edit').fill('E2E coffee story');
  await page.getByRole('button', { name: 'Create and import media' }).click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]{36}\/import$/);
  const projectId = page.url().split('/')[4]!;

  // ---- import: real files, content validation, processing ----
  await page.locator('input[type=file]').setInputFiles([fx.video, fx.clean, fx.broll, fx.logo, fx.srt, fx.fake]);
  await expect(page.getByText(/Unrecognized or corrupt media/)).toBeVisible();
  await expect(page.getByText('Ready', { exact: true })).toHaveCount(5, { timeout: 120_000 });

  // ---- analysis: measured results + transcript from the SRT ----
  await page.getByRole('link', { name: /Media analysis/ }).click();
  await page.getByRole('button', { name: /^voiceover/ }).click();
  await expect(page.getByText('Speech & levels')).toBeVisible();
  await page.getByLabel('Subtitle file').selectOption({ label: 'voiceover' });
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByText('Transcript imported')).toBeVisible();
  await expect(page.getByText('We roast the coffee beans every morning.')).toBeVisible();

  // ---- sync: recovers the known +750 ms offset ----
  await page.getByRole('link', { name: /Audio sync/ }).click();
  await page.getByRole('button', { name: 'Auto-sync' }).click();
  await expect(page.getByText(/^\+7[3-6]\d ms$/)).toBeVisible();
  await expect(page.getByText('Not approved')).toBeVisible();
  await page.getByRole('button', { name: 'Approve sync' }).click();
  await expect(page.getByText('Approved', { exact: true })).toBeVisible();

  // ---- rough cut ----
  await page.getByRole('link', { name: /Rough cut/ }).click();
  await page.getByRole('button', { name: 'Suggest cuts' }).click();
  await expect(page.getByText(/accepted\)/)).toBeVisible();
  // Edit by transcript: cut a line, see it struck out, and put it back.
  const line = page.getByRole('group', { name: 'Words in the footage' }).getByRole('button').first();
  await line.click();
  await page.getByRole('button', { name: 'Cut words' }).click();
  await expect(line).toHaveAccessibleName(/, cut$/);
  await expect(page.getByText(/^You cut "/)).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, 'edit-by-transcript.png'), fullPage: true });
  await expect(page.getByText(/→ 0:0[1-9]\.\d \(\d+% removed\)/)).toBeVisible(); // overlapping cuts count once
  await line.click();
  await page.getByRole('button', { name: 'Put back' }).click();
  await expect(line).not.toHaveAccessibleName(/, cut$/);
  await page.getByRole('button', { name: 'Build rough cut' }).click();
  await expect(page.getByText(/Rough cut built: \d+ segments, dialogue from clean audio/)).toBeVisible();
  let tl = await timeline(page.request, projectId);
  const segments = track(tl, 'video').length;
  expect(segments).toBeGreaterThan(1);
  expect(track(tl, 'dialogue')).toHaveLength(segments);

  // ---- captions follow the edit ----
  await page.getByRole('link', { name: /Captions/ }).click();
  await page.getByRole('button', { name: 'Generate from transcript' }).click();
  await expect(page.getByText(/captions created from the transcript/)).toBeVisible();
  tl = await timeline(page.request, projectId);
  expect(track(tl, 'caption').length).toBeGreaterThan(0);

  // ---- graphics ----
  await page.getByRole('link', { name: /Motion graphics/ }).click();
  await page.getByRole('button', { name: 'Lower third' }).click();
  await saved(page);
  tl = await timeline(page.request, projectId);
  const lower = track(tl, 'graphics')[0]!;
  expect(lower).toMatchObject({ start: 0, duration: 120, text: 'Name Surname — Role' });

  // ---- timeline: drag, trim, split, undo — each persisted ----
  await page.getByRole('link', { name: /^Timeline/ }).click();
  await page.getByRole('button', { name: 'Snapping' }).click(); // exact pixel→frame mapping for the assertions
  const clip = page.getByRole('button', { name: /^Name Surname — Role,/ });
  const box = (await clip.boundingBox())!;
  // default zoom is 40 px per second: 80 px = 2 s = 60 frames
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 4 });
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  await saved(page);
  await expect.poll(async () => track(await timeline(page.request, projectId), 'graphics')[0]!.start).toBe(60);

  const box2 = (await clip.boundingBox())!;
  await page.mouse.move(box2.x + box2.width - 2, box2.y + box2.height / 2); // right trim handle
  await page.mouse.down();
  await page.mouse.move(box2.x + box2.width - 42, box2.y + box2.height / 2, { steps: 5 });
  await page.mouse.up();
  await saved(page);
  await expect.poll(async () => track(await timeline(page.request, projectId), 'graphics')[0]!.duration).toBe(90);

  await clip.click();
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowRight'); // playhead inside the graphic (3 s = frame 90)
  await page.keyboard.press('s');
  await expect.poll(async () => track(await timeline(page.request, projectId), 'graphics').length).toBe(2);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => track(await timeline(page.request, projectId), 'graphics').length).toBe(1);

  // ---- QC + export + download ----
  await page.getByRole('link', { name: /Preview & QC/ }).click();
  await expect(page.getByText(/0 errors/)).toBeVisible();
  await page.getByRole('link', { name: /Export/ }).click();
  await page.getByLabel('Resolution').selectOption('720p');
  await page.getByLabel('Quality').selectOption('draft');
  await page.getByRole('button', { name: 'Export MP4' }).click();
  await expect(page.getByText('Finished', { exact: true })).toBeVisible({ timeout: 300_000 });
  await expect(page.getByText('Plays from start to end: yes')).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: /^Download/ }).click()]);
  const out = path.join(os.tmpdir(), `e2e-export-${Date.now()}.mp4`);
  await download.saveAs(out);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', out]).toString());
  expect(probe.streams.map((s: { codec_name: string }) => s.codec_name).sort()).toEqual(['aac', 'h264']);
  tl = await timeline(page.request, projectId);
  const expected = Math.max(...tl.data.tracks.flatMap((t) => t.clips.map((c) => c.start + c.duration))) / tl.data.fps;
  expect(Number(probe.format.duration)).toBeCloseTo(expected, 1);
  fs.rmSync(out, { force: true });

  // ---- share with a teammate ----
  await page.getByRole('link', { name: 'Team' }).click();
  await page.getByPlaceholder('name@company.com').fill('e2e-editor@example.com');
  await page.getByRole('button', { name: 'Create invite link' }).click();
  await expect(page.getByLabel('Invite link', { exact: true })).toHaveValue(/\/invite\/[\w-]{40,}$/);
  const link = await page.getByLabel('Invite link', { exact: true }).inputValue();
  const mate = await browser.newContext();
  const mp = await mate.newPage();
  await mp.goto(link);
  await mp.getByRole('button', { name: 'No account? Create one' }).click();
  await mp.getByLabel('Email').fill('e2e-editor@example.com');
  await mp.getByLabel('Password').fill('a-long-test-password');
  await mp.getByRole('button', { name: 'Create account' }).click();
  await mp.getByRole('button', { name: 'Accept invite' }).click();
  await expect(mp.getByRole('link', { name: 'Open E2E coffee story' })).toBeVisible();
  await expect(mp.getByText('Shared', { exact: true })).toBeVisible();
  await mate.close();

  // ---- every page fits a phone screen ----
  await page.setViewportSize({ width: 390, height: 844 });
  for (const url of ['/', '/new', '/team', ...STAGES.map((s) => `/p/${projectId}/${s}`)]) {
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width, `horizontal overflow on ${url}`).toBeLessThanOrEqual(391);
  }
});
