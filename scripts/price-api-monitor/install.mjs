import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectUrl } from './health.mjs';

if (process.platform !== 'darwin') throw new Error('Install this LaunchAgent on macOS.');
const source = dirname(fileURLToPath(import.meta.url));
const repo = dirname(dirname(source));
const root = join(homedir(), 'Library/Application Support/FuelUpPriceAPIMonitor');
const label = 'com.fuelup.price-api-monitor';
const domain = 'gui/' + process.getuid();
const template = join(homedir(), 'Library/LaunchAgents', label + '.plist');
const codex = ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', '/opt/homebrew/bin/codex'].find(existsSync);
if (!codex) throw new Error('Install and sign in to Codex first.');
execFileSync(codex, ['login', 'status'], { stdio: 'inherit' });
const { url, key } = JSON.parse(readFileSync(join(repo, 'app.json'), 'utf8')).expo.extra.supabase;
if (url !== projectUrl || !key) throw new Error('Expected the production app public configuration.');
mkdirSync(root, { recursive: true, mode: 0o700 });
mkdirSync(dirname(template), { recursive: true });
const ctl = (...args) => execFileSync('/bin/launchctl', args, { stdio: 'pipe' });
let loaded = true;
try { ctl('print', domain + '/' + label); } catch { loaded = false; }
if (loaded) {
  const stateFile = join(root, 'state.json');
  if (existsSync(stateFile) && JSON.parse(readFileSync(stateFile)).queue.length) throw new Error('An incident is pending. Wait for delivery before reinstalling.');
  ctl('bootout', domain + '/' + label);
}
for (const name of ['worker.mjs', 'health.mjs']) copyFileSync(join(source, name), join(root, name));
writeFileSync(join(root, 'config.json'), JSON.stringify({ repo, codex, url, key }), { mode: 0o600 });
const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const path = dirname(process.execPath) + ':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
writeFileSync(template, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(join(root, 'worker.mjs'))}</string></array>
<key>WorkingDirectory</key><string>${xml(root)}</string>
<key>EnvironmentVariables</key><dict><key>HOME</key><string>${xml(homedir())}</string><key>PATH</key><string>${xml(path)}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>Umask</key><integer>63</integer><key>StandardErrorPath</key><string>${xml(join(root, 'worker.log'))}</string>
</dict></plist>\n`, { mode: 0o600 });
execFileSync('/usr/bin/plutil', ['-lint', template]);
ctl('enable', domain + '/' + label);
ctl('bootstrap', domain, template);
console.log('Installed the always-running price API monitor in ' + root);
