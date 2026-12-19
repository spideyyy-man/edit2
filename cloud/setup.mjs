// Prepares a private GitHub repository for cloud renders: npm run cloud:setup -- owner/name
// Makes the repository when it does not exist, refuses a public one, and puts cloud/render.yml in it. Safe to run again.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const repo = process.argv[2] ?? '';
if (!/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9_][\w.-]*$/.test(repo)) {
  console.error('Name the repository: npm run cloud:setup -- owner/name');
  process.exit(1);
}
const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const visible = () => JSON.parse(gh(['repo', 'view', repo, '--json', 'isPrivate'])).isPrivate;

let isPrivate;
try { isPrivate = visible(); } catch (e) {
  if (!/could not resolve to a repository|not found/i.test(String(e.stderr))) { console.error(String(e.stderr || e.message)); process.exit(1); }
  gh(['repo', 'create', repo, '--private', '--add-readme', '--description', 'Renders EDIT2 sends to the cloud. Files are deleted after each render.']);
  console.log(`Created the private repository ${repo}.`);
  isPrivate = visible();
}
if (isPrivate !== true) { console.error(`${repo} is public, so anyone could see your videos there. Use a private repository.`); process.exit(1); }

const file = `repos/${repo}/contents/.github/workflows/render.yml`;
const content = fs.readFileSync(new URL('./render.yml', import.meta.url)).toString('base64');
let sha = null;
try { sha = JSON.parse(gh(['api', file])).sha; } catch (e) { if (!/404/.test(String(e.stderr))) throw e; }
gh(['api', '-X', 'PUT', file, '-f', 'message=EDIT2 render workflow', '-f', `content=${content}`, ...(sha ? ['-f', `sha=${sha}`] : [])]);
console.log(`${repo} is ready. In EDIT2 open Settings, General, and enter it as the cloud render repository.`);
