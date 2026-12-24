import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

// The "Your Claude" card in Settings, at desktop and phone widths. /api/me/claude is answered here, so no Claude program
// runs, no key is checked with Anthropic and nobody signs in. Screenshots go to e2e-artifacts for a look.

const SHOTS = process.env.E2E_ARTIFACT_DIR || path.join(process.cwd(), 'e2e-artifacts');
const HERE_ONLY = 'Signing in with a Claude account works only on the computer EDIT2 runs on for now. Use an API key here.';
interface Card { kind: 'key' | 'account' | null; hint: string | null; usesComputer: boolean; canSignInHere: boolean; signingIn: boolean; signInProblem: string | null }
const none: Card = { kind: null, hint: null, usesComputer: false, canSignInHere: true, signingIn: false, signInProblem: null };

async function shoot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(SHOTS, `own-claude-${name}.png`), fullPage: true });
}

const setup = {
  repo: 'spideyyy-man/edit2',
  host: 'edit2-renders.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
  prompt: "You run one fixed script.\n\n1. Run: node cloud/render-job.mjs start 'https://edit2-renders.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/cloud/' '<ticket>'",
};
const TASK_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_e2e/fire';

test('the "Your Claude" card: every state, a key, a refused key, signing in, at 1280x900 and 390x844', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'No account? Create one' }).click();
  await page.getByLabel('Email').fill('e2e-own-claude@example.com');
  await page.getByLabel('Password').fill('a-long-test-password');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();

  let card: Card = none;
  let down = false;
  const keys: string[] = [];
  await page.route('**/api/me/claude', (route) => route.fulfill(down ? { status: 500, json: { error: 'The server could not answer' } } : { json: card }));
  await page.route('**/api/me/claude/key', (route) => {
    const { apiKey } = route.request().postDataJSON() as { apiKey: string };
    keys.push(apiKey);
    if (apiKey !== 'sk-ant-good-1234') return route.fulfill({ status: 400, json: { error: 'The provider rejected this key', code: 'key_refused' } });
    card = { ...none, kind: 'key', hint: '…1234' };
    return route.fulfill({ json: card });
  });
  await page.route('**/api/me/claude/sign-in', (route) => { card = { ...none, signingIn: true }; return route.fulfill({ status: 202, json: card }); });

  const noTask = { connected: false, hint: null as string | null, setup: setup as typeof setup | null, reason: '' };
  let task = noTask;
  await page.route('**/api/me/cloud-task', (route) => {
    const method = route.request().method();
    if (method === 'PUT') {
      const { url } = route.request().postDataJSON() as { url: string };
      if (url !== TASK_URL) return route.fulfill({ status: 400, json: { error: 'That is not a task address from claude.ai' } });
      task = { ...noTask, connected: true, hint: '…wxyz' };
    }
    if (method === 'DELETE') task = noTask;
    return route.fulfill({ json: task });
  });

  for (const [w, h, size] of [[1280, 900, 'desktop'], [390, 844, 'phone']] as const) {
    card = none;
    await page.setViewportSize({ width: w, height: h });
    await page.goto('/settings');
    const panel = page.locator('section', { has: page.getByRole('heading', { name: 'Your Claude' }) });
    // The badge's own row: "Claude account" is also the heading of the account choice below it.
    const badge = panel.getByText('Your edits run on', { exact: true }).locator('xpath=..');
    await expect(badge.getByText('Not connected', { exact: true })).toBeVisible();
    await expect(panel.getByText("Uses your Pro, Max, Ultra or Team plan. You sign in on Anthropic's own page.")).toBeVisible();
    await expect(panel.getByText('Billed to your Claude Console account.')).toBeVisible();
    await shoot(page, `none-${size}`);

    // A refused key says why, and nothing changes.
    const field = panel.getByLabel('Claude API key');
    await field.fill('sk-ant-bad-0000');
    await panel.getByRole('button', { name: 'Save key' }).click();
    await expect(panel.getByRole('status')).toHaveText(/The provider rejected this key/);
    await expect(badge.getByText('Not connected', { exact: true })).toBeVisible();
    await expect(field).toHaveValue('sk-ant-bad-0000');

    // A good key is saved, the field empties and the badge names it.
    await field.fill('sk-ant-good-1234');
    await panel.getByRole('button', { name: 'Save key' }).click();
    await expect(badge.getByText('API key …1234')).toBeVisible();
    await expect(field).toHaveValue('');
    await shoot(page, `key-${size}`);

    for (const [state, text] of [[{ ...none, usesComputer: true }, "This computer's Claude"], [{ ...none, kind: 'account' }, 'Claude account']] as const) {
      card = state;
      await page.reload();
      await expect(badge.getByText(text, { exact: true })).toBeVisible();
    }

    // Signing in: the card says where to finish, and asks again until the account is there.
    card = none;
    await page.reload();
    await panel.getByRole('button', { name: 'Sign in with Claude' }).click();
    await expect(panel.getByText('Finish signing in in the browser window that opened.')).toBeVisible();
    await shoot(page, `signing-in-${size}`);

    // A poll that fails leaves the card in place with a note, which the next good answer clears.
    // The query retries a 500 twice (after 1s and 2s), so every attempt fails until the note shows.
    down = true;
    await expect(panel.getByRole('alert')).toHaveText('The server could not answer', { timeout: 10_000 });
    await expect(badge.getByText('Not connected', { exact: true })).toBeVisible();
    down = false;
    await expect(panel.getByRole('alert')).toHaveCount(0, { timeout: 10_000 });

    // A sign-in that ends without success says why.
    card = { ...none, signInProblem: 'The sign-in was not finished' };
    await expect(panel.getByRole('alert')).toHaveText('The sign-in was not finished', { timeout: 10_000 });
    await expect(badge.getByText('Not connected', { exact: true })).toBeVisible();
    await expect(panel.getByText('Finish signing in in the browser window that opened.')).toHaveCount(0);

    await panel.getByRole('button', { name: 'Sign in with Claude' }).click();
    await expect(panel.getByRole('alert')).toHaveCount(0);
    card = { ...none, kind: 'account' };
    await expect(badge.getByText('Claude account', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByText('Finish signing in in the browser window that opened.')).toHaveCount(0);

    // From another computer: no sign-in, and why.
    card = { ...none, canSignInHere: false };
    await page.reload();
    await expect(panel.getByRole('button', { name: 'Sign in with Claude' })).toBeDisabled();
    await expect(panel.getByText(HERE_ONLY)).toBeVisible();
    await shoot(page, `elsewhere-${size}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), 'nothing runs off the side').toBeLessThanOrEqual(w);

    // Rendering on your Claude: not available, the steps, a refused address, connected, removed.
    task = { ...noTask, setup: null, reason: 'Rendering on your Claude needs a storage bucket.' };
    await page.reload();
    await expect(panel.getByText(task.reason)).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Connect task' })).toHaveCount(0);
    task = noTask;
    await page.reload();
    await expect(panel.getByRole('button', { name: 'Copy prompt' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Copy address' })).toBeVisible();
    await panel.getByLabel('Task API address').fill('https://example.com/fire');
    await panel.getByLabel('Task token').fill('sk-ant-oat01-e2e-wxyz');
    await panel.getByRole('button', { name: 'Connect task' }).click();
    await expect(panel.getByRole('status')).toHaveText(/not a task address/);
    await shoot(page, `task-steps-${size}`);
    await panel.getByLabel('Task API address').fill(TASK_URL);
    await panel.getByRole('button', { name: 'Connect task' }).click();
    await expect(panel.getByText('Token …wxyz')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Copy prompt' })).toBeHidden();
    await panel.getByText('Setup steps').click();
    await expect(panel.getByLabel('Task token')).toHaveValue('');
    expect(await page.evaluate(() => document.documentElement.scrollWidth), 'nothing runs off the side').toBeLessThanOrEqual(w);
    await shoot(page, `task-connected-${size}`);
    await panel.getByRole('button', { name: 'Disconnect task' }).click();
    const sure = page.getByRole('dialog', { name: 'Disconnect your claude.ai task?' });
    await expect(sure.getByRole('button', { name: 'Keep it' })).toBeFocused();
    await sure.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(panel.getByText('Task connected')).toHaveCount(0);
  }
  expect(keys).toEqual(['sk-ant-bad-0000', 'sk-ant-good-1234', 'sk-ant-bad-0000', 'sk-ant-good-1234']);
});
