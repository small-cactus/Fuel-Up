const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Load pure functions from reviewPromptEngine.js in a clean Node sandbox (without RN runtime).
function loadPureEngine() {
  const srcPath = path.join(__dirname, '..', 'src', 'lib', 'reviewPromptEngine.js');
  let code = fs.readFileSync(srcPath, 'utf8');
  code = code
    .replace(/^import .*?;\s*$/gm, '')
    .replace(/export function /g, 'function ')
    .replace(/export const /g, 'const ')
    .replace(/export default .*?;\s*$/gm, '');
  code += '\nmodule.exports = { createDefaultReviewState, migrateReviewState, normalizeReviewConfig, computePriceSpreadCents, computeSatisfactionScore, selectCandidateTriggerTier, evaluateReviewPromptEligibility };';

  const sandbox = {
    module: { exports: {} },
    exports: {},
    Platform: { OS: 'ios' },
    AsyncStorage: { getItem: async () => null, setItem: async () => {} },
    getRemoteConfig: () => ({}),
    flushTelemetry: async () => {},
    trackInstallationEvent: async () => {},
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
  };
  vm.runInNewContext(code, sandbox);
  return sandbox.module.exports;
}

const engine = loadPureEngine();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

test('blocks low-rating risk via every hard veto even when score >= 100', () => {
  const now = Date.parse('2026-12-10T18:00:00Z');
  const happyState = {
    ...engine.createDefaultReviewState(now - 5 * DAY),
    activeDays: ['2026-12-06', '2026-12-08', '2026-12-10'],
    completedGoTrips: 1,
    lastCompletedGoAtMs: now - 2 * HOUR,
    openedValidPriceAlert: true,
    lastValidAlertAtMs: now - 1 * HOUR,
    priceAlertsEnabled: true,
  };
  const baseCtx = {
    now,
    stationCount: 12,
    priceSpreadCents: 45,
    loadMs: 320,
    networkHealthy: true,
    onboardingComplete: true,
    locationGranted: true,
    highwayActive: false,
    speedMph: 0,
    isIdleOnHome: true,
    appVersion: '1.0.7',
  };

  assert.equal(engine.evaluateReviewPromptEligibility(happyState, {}, baseCtx).eligible, true);
  assert.equal(engine.evaluateReviewPromptEligibility(happyState, {}, baseCtx).triggerTier, 'post_go_return');

  // Crash veto
  let res = engine.evaluateReviewPromptEligibility({ ...happyState, lastCrashAtMs: now - 3 * DAY }, {}, baseCtx);
  assert.equal(res.eligible, false);
  assert.ok(res.vetoReasons.includes('recent_crash'));

  // Go bounce veto
  res = engine.evaluateReviewPromptEligibility({ ...happyState, lastBounceAtMs: now - 2 * DAY }, {}, baseCtx);
  assert.equal(res.eligible, false);
  assert.ok(res.vetoReasons.includes('recent_go_bounce'));

  // Client error veto
  res = engine.evaluateReviewPromptEligibility({ ...happyState, lastErrorAtMs: now - 1 * DAY }, {}, baseCtx);
  assert.equal(res.eligible, false);
  assert.ok(res.vetoReasons.includes('recent_error'));

  // Empty search veto
  res = engine.evaluateReviewPromptEligibility({ ...happyState, lastEmptyAtMs: now - 2 * DAY }, {}, baseCtx);
  assert.equal(res.eligible, false);
  assert.ok(res.vetoReasons.includes('recent_empty_search'));

  // Manual settings refresh veto (1 day window)
  res = engine.evaluateReviewPromptEligibility({ ...happyState, lastManualRefreshAtMs: now - 6 * HOUR }, {}, baseCtx);
  assert.equal(res.eligible, false);
  assert.ok(res.vetoReasons.includes('recent_manual_refresh'));

  // Driving speed / Highway Corridor active veto
  res = engine.evaluateReviewPromptEligibility(happyState, {}, { ...baseCtx, highwayActive: true });
  assert.equal(res.eligible, false);
  assert.ok(res.vetoReasons.includes('highway_active'));

  res = engine.evaluateReviewPromptEligibility(happyState, {}, { ...baseCtx, speedMph: 45 });
  assert.equal(res.eligible, false);
  assert.ok(res.vetoReasons.includes('driving_speed'));

  // Slow load veto (> 4000 ms)
  res = engine.evaluateReviewPromptEligibility(happyState, {}, { ...baseCtx, loadMs: 4500 });
  assert.equal(res.eligible, false);
  assert.ok(res.vetoReasons.includes('slow_load'));

  // Server-side kill switch veto
  res = engine.evaluateReviewPromptEligibility(happyState, { enabled: false, configVersion: 9 }, baseCtx);
  assert.equal(res.eligible, false);
  assert.equal(res.configVersion, 9);
  assert.ok(res.vetoReasons.includes('remote_disabled'));
});

test('server-side remote config dynamically controls score threshold, tiers, and cooldowns', () => {
  const now = Date.parse('2026-12-10T18:00:00Z');
  const habitState = {
    ...engine.createDefaultReviewState(now - 4 * DAY),
    activeDays: ['2026-12-07', '2026-12-08', '2026-12-10'],
    trendsViewed: true,
    hasCustomizedPreferences: true,
    priceAlertsEnabled: true,
  };
  // Score = 45 (3 days) + 10 (trends) + 10 (prefs) + 15 (alerts) = 80
  const ctx = {
    now,
    stationCount: 8,
    priceSpreadCents: 30,
    loadMs: 420,
    networkHealthy: true,
    onboardingComplete: true,
    locationGranted: true,
    highwayActive: false,
    speedMph: 0,
    isIdleOnHome: true,
    appVersion: '1.0.7',
  };

  let res = engine.evaluateReviewPromptEligibility(habitState, {}, ctx);
  assert.equal(res.eligible, true);
  assert.equal(res.triggerTier, 'high_spread_habit');
  assert.equal(res.score, 80);

  // Raise minScore server-side -> immediately suppresses
  res = engine.evaluateReviewPromptEligibility(habitState, { minScore: 90 }, ctx);
  assert.equal(res.eligible, false);

  // Disable highSpreadHabit tier server-side -> suppresses
  res = engine.evaluateReviewPromptEligibility(habitState, { tiersEnabled: { highSpreadHabit: false } }, ctx);
  assert.equal(res.eligible, false);

  // Same-version lock and 45d cooldown
  const promptedState = { ...habitState, promptTimestampsMs: [now - 10 * DAY], promptedVersions: ['1.0.7'] };
  res = engine.evaluateReviewPromptEligibility(promptedState, {}, ctx);
  assert.equal(res.eligible, false);
  assert.ok(res.vetoReasons.includes('already_prompted_version'));
  assert.ok(res.vetoReasons.includes('cooldown_active'));
});

test('computePriceSpreadCents ignores single extreme outlier via p75 spread', () => {
  const spread = engine.computePriceSpreadCents([
    { price: 2.89 },
    { price: 2.95 },
    { price: 3.09 },
    { price: 3.19 },
    { price: 5.99 },
  ]);
  assert.equal(spread, 30); // 3.19 - 2.89 = 30 cents (not 310 from $5.99 outlier)
});

test('migrateReviewState v1 -> v2 clears stale false-positive crash veto while keeping user history', () => {
  const now = Date.parse('2026-12-15T18:00:00Z');
  const v1State = {
    schemaVersion: 1,
    firstSeenAtMs: now - 4 * DAY,
    activeDays: ['2026-12-12', '2026-12-14', '2026-12-15'],
    completedGoTrips: 1,
    lastCompletedGoAtMs: now - 2 * HOUR,
    lastCrashAtMs: now - 1 * DAY,
    promptTimestampsMs: [],
    promptedVersions: [],
  };
  const migrated = engine.migrateReviewState(v1State, now);
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.state.schemaVersion, 2);
  assert.equal(migrated.state.lastCrashAtMs, 0);
  assert.equal(migrated.state.completedGoTrips, 1);
  assert.deepEqual(migrated.state.activeDays, v1State.activeDays);

  // Subsequent v2 real crashes remain preserved
  const v2WithRealCrash = { ...migrated.state, lastCrashAtMs: now - 1 * HOUR };
  const afterReload = engine.migrateReviewState(v2WithRealCrash, now);
  assert.equal(afterReload.migrated, false);
  assert.equal(afterReload.state.lastCrashAtMs, now - 1 * HOUR);
});
