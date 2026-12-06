/**
 * Search-radius range regression guard.
 *
 * The `[MIN, MAX] = [2, 15]` mile range was determined empirically by
 * sweeping a cold launch at ~20 US locations (dense urban → extreme rural)
 * and recording how many GasBuddy-returned stations fall inside each
 * candidate filter radius. See the inline comment in
 * `src/lib/fuelSearchState.js` for the full rationale.
 *
 * This test pins the numbers so they cannot drift silently:
 *   - `normalizeSearchRadiusMiles` clamps to the [2, 15] range.
 *   - Legacy persisted values from the old [3, 25] slider snap into the
 *     new range (so an upgrading user's stored `25` becomes `15`, not a
 *     dangling 25 that has no slider notch).
 *   - The `RADIUS_OPTIONS` array in `app/(tabs)/settings.js` matches the
 *     validated range and has at least one value at each boundary.
 *   - Filter signatures stay stable across normalization (so two
 *     preferences that normalize to the same value also produce the same
 *     cache key).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_SEARCH_RADIUS_MILES,
    WIDE_FUEL_DEFAULT_SEARCH_RADIUS_MILES,
    MAX_SEARCH_RADIUS_MILES,
    MIN_SEARCH_RADIUS_MILES,
    buildFuelSearchCriteriaSignature,
    defaultSearchRadiusForFuel,
    normalizeFuelSearchPreferences,
    normalizeSearchRadiusMiles,
    recommendedSearchRadiusForDensity,
} from '../src/lib/fuelSearchState.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS_PATH = path.join(REPO_ROOT, 'app', '(tabs)', 'settings.js');

test('MIN_SEARCH_RADIUS_MILES and MAX_SEARCH_RADIUS_MILES pin the validated range', () => {
    assert.equal(MIN_SEARCH_RADIUS_MILES, 2);
    assert.equal(MAX_SEARCH_RADIUS_MILES, 15);
    assert.ok(
        MIN_SEARCH_RADIUS_MILES <= DEFAULT_SEARCH_RADIUS_MILES &&
        DEFAULT_SEARCH_RADIUS_MILES <= MAX_SEARCH_RADIUS_MILES,
        `DEFAULT_SEARCH_RADIUS_MILES (${DEFAULT_SEARCH_RADIUS_MILES}) must be within [${MIN_SEARCH_RADIUS_MILES}, ${MAX_SEARCH_RADIUS_MILES}]`
    );
});

test('normalizeSearchRadiusMiles clamps small positive values to MIN', () => {
    // Positive values below the MIN snap up to MIN. After the 0.5 → 1 round.
    assert.equal(normalizeSearchRadiusMiles(0.5), MIN_SEARCH_RADIUS_MILES);
    assert.equal(normalizeSearchRadiusMiles(1), MIN_SEARCH_RADIUS_MILES);
    assert.equal(normalizeSearchRadiusMiles(1.9), MIN_SEARCH_RADIUS_MILES);
});

test('normalizeSearchRadiusMiles resolves non-positive values to DEFAULT (then clamped)', () => {
    // 0 and negative values are rejected by `toPositiveNumber` and fall
    // through to DEFAULT. DEFAULT is already inside [MIN, MAX] so the
    // clamp is a no-op.
    assert.equal(normalizeSearchRadiusMiles(0), DEFAULT_SEARCH_RADIUS_MILES);
    assert.equal(normalizeSearchRadiusMiles(-5), DEFAULT_SEARCH_RADIUS_MILES);
    assert.equal(normalizeSearchRadiusMiles(-999), DEFAULT_SEARCH_RADIUS_MILES);
});

test('normalizeSearchRadiusMiles clamps values above MAX to MAX', () => {
    assert.equal(normalizeSearchRadiusMiles(16), MAX_SEARCH_RADIUS_MILES);
    assert.equal(normalizeSearchRadiusMiles(20), MAX_SEARCH_RADIUS_MILES);
    assert.equal(normalizeSearchRadiusMiles(25), MAX_SEARCH_RADIUS_MILES);
    assert.equal(normalizeSearchRadiusMiles(100), MAX_SEARCH_RADIUS_MILES);
});

test('normalizeSearchRadiusMiles preserves valid in-range values', () => {
    assert.equal(normalizeSearchRadiusMiles(2), 2);
    assert.equal(normalizeSearchRadiusMiles(3), 3);
    assert.equal(normalizeSearchRadiusMiles(5), 5);
    assert.equal(normalizeSearchRadiusMiles(10), 10);
    assert.equal(normalizeSearchRadiusMiles(15), 15);
});

test('normalizeSearchRadiusMiles rounds fractional values before clamping', () => {
    assert.equal(normalizeSearchRadiusMiles(2.4), 2);
    assert.equal(normalizeSearchRadiusMiles(2.6), 3);
    assert.equal(normalizeSearchRadiusMiles(14.4), 14);
    assert.equal(normalizeSearchRadiusMiles(14.6), 15);
    assert.equal(normalizeSearchRadiusMiles(14.9), 15);
});

test('normalizeSearchRadiusMiles coerces non-numeric input to the default', () => {
    assert.equal(normalizeSearchRadiusMiles(null), DEFAULT_SEARCH_RADIUS_MILES);
    assert.equal(normalizeSearchRadiusMiles(undefined), DEFAULT_SEARCH_RADIUS_MILES);
    assert.equal(normalizeSearchRadiusMiles('abc'), DEFAULT_SEARCH_RADIUS_MILES);
    assert.equal(normalizeSearchRadiusMiles(NaN), DEFAULT_SEARCH_RADIUS_MILES);
});

test('normalizeFuelSearchPreferences snaps legacy stored radii into the new range', () => {
    // A user upgrading from the old [3, 5, 10, 15, 20, 25] slider could
    // have any of these persisted values. They must all resolve to a
    // slider notch in the new [2, 3, 5, 10, 15] range.
    const legacyValues = [3, 5, 10, 15, 20, 25];
    legacyValues.forEach(legacyValue => {
        const normalized = normalizeFuelSearchPreferences({
            searchRadiusMiles: legacyValue,
        });
        assert.ok(
            normalized.searchRadiusMiles >= MIN_SEARCH_RADIUS_MILES &&
            normalized.searchRadiusMiles <= MAX_SEARCH_RADIUS_MILES,
            `Legacy value ${legacyValue} should normalize into [${MIN_SEARCH_RADIUS_MILES}, ${MAX_SEARCH_RADIUS_MILES}], got ${normalized.searchRadiusMiles}`
        );
    });
    // Explicit mappings: the old max (25) must snap to the new max (15).
    assert.equal(
        normalizeFuelSearchPreferences({ searchRadiusMiles: 25 }).searchRadiusMiles,
        15
    );
    assert.equal(
        normalizeFuelSearchPreferences({ searchRadiusMiles: 20 }).searchRadiusMiles,
        15
    );
    // In-range legacy values stay unchanged.
    assert.equal(
        normalizeFuelSearchPreferences({ searchRadiusMiles: 3 }).searchRadiusMiles,
        3
    );
    assert.equal(
        normalizeFuelSearchPreferences({ searchRadiusMiles: 10 }).searchRadiusMiles,
        10
    );
});

test('buildFuelSearchCriteriaSignature collapses legacy radii to the clamped value', () => {
    const legacySignature = buildFuelSearchCriteriaSignature({
        preferredOctane: 'regular',
        searchRadiusMiles: 25,
        preferredProvider: 'gasbuddy',
        minimumRating: 0,
    });
    const clampedSignature = buildFuelSearchCriteriaSignature({
        preferredOctane: 'regular',
        searchRadiusMiles: 15,
        preferredProvider: 'gasbuddy',
        minimumRating: 0,
    });
    assert.equal(
        legacySignature,
        clampedSignature,
        'Legacy 25-mile radius must produce the same signature as the clamped 15-mile value'
    );
});

test('NativeSettingsForm wires the slider to MIN/MAX search radius constants', () => {
    // The settings screen now renders a native SwiftUI Slider that pulls
    // its bounds directly from `MIN_SEARCH_RADIUS_MILES` /
    // `MAX_SEARCH_RADIUS_MILES`, replacing the discrete `RADIUS_OPTIONS`
    // notch array. Pin those constants here so a future refactor can't
    // silently change the slider range.
    const NATIVE_FORM_PATH = path.join(
        REPO_ROOT,
        'src',
        'components',
        'settings',
        'NativeSettingsForm.js'
    );
    const source = fs.readFileSync(NATIVE_FORM_PATH, 'utf8');
    const importMatch = source.match(
        /import\s*\{([\s\S]*?)\}\s*from\s*'\.\.\/\.\.\/lib\/fuelSearchState'/
    );
    assert.ok(
        importMatch,
        'NativeSettingsForm must import from ../../lib/fuelSearchState'
    );
    const importNames = importMatch[1];
    assert.ok(
        importNames.includes('MIN_SEARCH_RADIUS_MILES'),
        'NativeSettingsForm must import MIN_SEARCH_RADIUS_MILES from fuelSearchState'
    );
    assert.ok(
        importNames.includes('MAX_SEARCH_RADIUS_MILES'),
        'NativeSettingsForm must import MAX_SEARCH_RADIUS_MILES from fuelSearchState'
    );
    assert.ok(
        /min=\{MIN_SEARCH_RADIUS_MILES\}/.test(source),
        'NativeSettingsForm Slider must use MIN_SEARCH_RADIUS_MILES as its `min` prop'
    );
    assert.ok(
        /max=\{MAX_SEARCH_RADIUS_MILES\}/.test(source),
        'NativeSettingsForm Slider must use MAX_SEARCH_RADIUS_MILES as its `max` prop'
    );
});

test('defaultSearchRadiusForFuel defaults gas to 10 mi and Diesel/E85 to 12 mi within [MIN, MAX]', () => {
    assert.equal(DEFAULT_SEARCH_RADIUS_MILES, 10);
    assert.equal(WIDE_FUEL_DEFAULT_SEARCH_RADIUS_MILES, 12);
    assert.equal(defaultSearchRadiusForFuel({ preferredOctane: 'regular' }), 10);
    assert.equal(defaultSearchRadiusForFuel({ preferredOctane: 'midgrade' }), 10);
    assert.equal(defaultSearchRadiusForFuel({ preferredOctane: 'premium' }), 10);
    assert.equal(defaultSearchRadiusForFuel({ preferredOctane: 'diesel' }), 12);
    assert.equal(defaultSearchRadiusForFuel({ preferredOctane: 'e85' }), 12);
    assert.equal(defaultSearchRadiusForFuel({ preferredOctane: 'regular', requiresE85: true }), 12);
    assert.equal(defaultSearchRadiusForFuel({}), 10);
});

test('onboarding radius defaults and native map zoom bounds stay aligned across JS and Swift', () => {
    const nativeOnboarding = fs.readFileSync(
        path.join(REPO_ROOT, 'src', 'screens', 'onboarding', 'NativeOnboarding.js'),
        'utf8'
    );
    assert.ok(
        /defaultSearchRadiusForFuel\(preferences\)/.test(nativeOnboarding),
        'NativeOnboarding.js must initialize searchRadiusMiles via defaultSearchRadiusForFuel'
    );
    assert.ok(
        !/searchRadiusMiles:\s*6\b/.test(nativeOnboarding),
        'NativeOnboarding.js must not hardcode searchRadiusMiles: 6'
    );

    const onboardingModel = fs.readFileSync(
        path.join(REPO_ROOT, 'modules', 'fuel-up-map-kit-routing', 'ios', 'Onboarding', 'OnboardingModel.swift'),
        'utf8'
    );
    assert.ok(/standardDefaultRadius\s*=\s*10\.0/.test(onboardingModel));
    assert.ok(/wideFuelDefaultRadius\s*=\s*12\.0/.test(onboardingModel));

    const cameraFit = fs.readFileSync(
        path.join(REPO_ROOT, 'modules', 'fuel-up-map-kit-routing', 'ios', 'ClusterLab', 'ClusterLabCameraFit.swift'),
        'utf8'
    );
    assert.ok(!/overviewFramingStations/.test(cameraFit));
    assert.ok(!/clampedOverviewDistance/.test(cameraFit));
    assert.ok(/focusPreferredMinDistance:\s*CLLocationDistance\s*=\s*6_000/.test(cameraFit));
    assert.ok(/focusHardMinDistance:\s*CLLocationDistance\s*=\s*3_500/.test(cameraFit));

    const focusInteraction = fs.readFileSync(
        path.join(REPO_ROOT, 'modules', 'fuel-up-map-kit-routing', 'ios', 'ClusterLab', 'ClusterLabFocusInteraction.swift'),
        'utf8'
    );
    assert.ok(!/if\s+probe\s*!=\s*nil/.test(focusInteraction), 'focusStation must run the exact same zoom algorithm for users and the probe');
    assert.ok(/isolationPlan/.test(focusInteraction), 'focusStation must isolate dense stations even when 3.5 km is insufficient');
    assert.ok(/recommendedRadiusMiles/.test(onboardingModel), 'OnboardingModel must consume density-optimized recommendedRadiusMiles');
});

test('recommendedSearchRadiusForDensity adapts cleanly from 6 mi (dense metros) to 14 mi (ultra-sparse)', () => {
    const makeStations = (countWithin5, extraWithin10 = 0) => [
        ...Array.from({ length: countWithin5 }, (_, i) => ({ distanceMiles: 0.5 + (i % 45) * 0.09 })),
        ...Array.from({ length: extraWithin10 }, (_, i) => ({ distanceMiles: 6.0 + (i % 10) * 0.35 })),
    ];

    // Before inventory loads, falls back to grade-based default.
    assert.equal(recommendedSearchRadiusForDensity({ preferredOctane: 'regular' }), 10);
    assert.equal(recommendedSearchRadiusForDensity({ preferredOctane: 'diesel' }), 12);

    // Dense metro (Clearwater 52, Tampa 83, LA 120) -> 6 mi.
    assert.equal(recommendedSearchRadiusForDensity({ stations: makeStations(52), hasInventory: true }), 6);
    assert.equal(recommendedSearchRadiusForDensity({ stations: makeStations(45), hasInventory: true }), 6);

    // Urban / dense diesel (20–44 within 5 mi) -> 8 mi.
    assert.equal(recommendedSearchRadiusForDensity({ stations: makeStations(35), hasInventory: true }), 8);
    assert.equal(recommendedSearchRadiusForDensity({ stations: makeStations(20), hasInventory: true }), 8);

    // Suburban (8–19 within 5 mi) -> 10 mi.
    assert.equal(recommendedSearchRadiusForDensity({ stations: makeStations(14), hasInventory: true }), 10);
    assert.equal(recommendedSearchRadiusForDensity({ stations: makeStations(8), hasInventory: true }), 10);

    // Rural (<8 within 5 mi, >=3 within 10 mi) -> 12 mi.
    assert.equal(recommendedSearchRadiusForDensity({ stations: makeStations(5, 3), hasInventory: true }), 12);
    assert.equal(recommendedSearchRadiusForDensity({ stations: makeStations(2, 1), hasInventory: true }), 12);

    // Ultra-sparse / rare E85 (<3 within 10 mi) -> 14 mi.
    assert.equal(recommendedSearchRadiusForDensity({ stations: makeStations(1, 1), hasInventory: true }), 14);
    assert.equal(recommendedSearchRadiusForDensity({ stations: [], hasInventory: true }), 14);

    // Works from raw coordinates when distanceMiles is omitted.
    const origin = { latitude: 27.9659, longitude: -82.8001 };
    const denseCoords = Array.from({ length: 50 }, (_, i) => ({
        latitude: 27.9659 + (i % 10) * 0.005,
        longitude: -82.8001 + Math.floor(i / 10) * 0.005,
    }));
    assert.equal(recommendedSearchRadiusForDensity({ stations: denseCoords, origin, hasInventory: true }), 6);
});
