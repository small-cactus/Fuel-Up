import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { deliverNext, intervalMs, observe, probe } from './health.mjs';

// launchd sets the working directory to the private installation directory.
const config = JSON.parse(readFileSync('config.json', 'utf8'));
const readState = () => {
  try { return JSON.parse(readFileSync('state.json', 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return { queue: [] }; }
};
const state = readState();
const save = () => {
  writeFileSync('state.tmp', JSON.stringify(state) + '\n', { mode: 0o600 });
  renameSync('state.tmp', 'state.json');
};

function repairPrompt(event) {
  return `Fuel Up production price API incident ${event.id}. The regular nearby-price read in Clearwater via ${config.url}/v1/gas-prices failed continuously from ${new Date(event.id).toISOString()} through ${new Date(event.confirmed).toISOString()}. Last probe: ${event.result}. This is one Mac's observation.
Immediately recheck the ordinary app request from multiple saved fixture locations. If healthy, report automatic recovery and stop. Distinguish network, authentication, and service failures. Review Agents.md, scripts/price-api-monitor, docs/operations/2026-12-06-price-serving-outage and docs/operations/2026-11-08-database-timeouts. Use bounded protected diagnostics. For a confirmed internal fault, apply the smallest tested repair under existing project authorization, verify live app reads and preserve evidence. Limit the incident to three repair attempts total across sessions. Record attempts before making changes and check existing evidence before retrying. Keep billing, pauses, provider budgets, cooldowns and research protections intact. Never trigger collection or change raw prices. Commit and push scoped verified changes. If an external blocker requires the owner, describe the exact action needed. Summarize your evidence and outcome.`;
}

function runCodex(prompt, report, checkOnly = false) {
  const fd = openSync(report + '.log', 'a', 0o600);
  const args = ['exec', '--sandbox', checkOnly ? 'read-only' : 'workspace-write', '-c', 'approval_policy="never"',
    '-c', 'sandbox_workspace_write.network_access=true', '--cd', config.repo, '--color', 'never',
    '--output-last-message', report, '-'];
  const purpose = checkOnly ? 'test-price-api-delivery' : 'repair-price-api';
  const child = spawn(config.codex, args, {
    argv0: 'fuel-up-' + purpose,
    env: { ...process.env, AGENT_JOB_TAG: `v1:codex:${config.originChat ?? 'unknown'}:fuel-up:${purpose}` },
    stdio: ['pipe', fd, fd], timeout: 45 * 60_000,
  });
  closeSync(fd);
  child.stdin.on('error', () => {}); // A failed launch may close stdin immediately.
  child.stdin.end(prompt);
  return new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
}

if (process.argv.includes('--delivery-test')) {
  const ok = await runCodex('Delivery test only. Use a read-only shell command to check that package.json and Agents.md are readable in the working directory. If both are readable, reply with exactly PRICE_MONITOR_READY.', 'delivery-test.txt', true);
  process.exitCode = ok && readFileSync('delivery-test.txt', 'utf8').trim() === 'PRICE_MONITOR_READY' ? 0 : 1;
} else {
  let busy = false;
  async function deliver() {
    const event = state.queue[0];
    if (busy || !event || event.nextTry > Date.now()) return;
    busy = true;
    try {
      await deliverNext(state, {
        save,
        send: event => runCodex(repairPrompt(event), 'incident-' + event.id + '.txt'),
        notify: () => {
          console.error('Codex delivery is delayed for incident', event.id);
          spawn('/usr/bin/osascript', ['-e', 'display notification "Codex could not accept the price API incident. Delivery will retry." with title "Fuel Up"'], { stdio: 'ignore' });
        },
      });
    } finally { busy = false; }
  }

  for (;;) {
    const started = Date.now();
    const result = await probe(config);
    const finished = Date.now();
    observe(state, result, finished);
    save();
    void deliver();
    // Align the next sample with the threshold if a regular tick would overshoot it.
    const threshold = state.firstFailure + 60_001;
    const next = threshold > finished ? Math.min(started + intervalMs, threshold) : started + intervalMs;
    await delay(Math.max(100, next - Date.now()));
  }
}
