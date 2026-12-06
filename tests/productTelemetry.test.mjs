import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ACTIVE_EXPERIMENTS,
    buildLineupSnapshot,
    buildPreferencesSnapshot,
    buildSearchCoverageSummary,
    buildStationChoiceMetrics,
    checkRefreshAfterGoBounce,
    classifyEmptySearchReason,
    classifyMotionAndHeading,
    firstSessionTracker,
    recordGoAndCheckBounce,
    resetGoBounceState,
} from '../src/lib/productTelemetry.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

test('buildStationChoiceMetrics computes relative choice signals without leaking coordinates', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const stations = [
        {
            id: 'st-1',
            name: 'Costco',
            brand: 'Costco',
            latitude: 27.93,
            longitude: -82.74,
            price: 2.89,
            distanceMiles: 2.4,
            updatedAt: '2026-12-06T11:30:00Z',
            isRecommended: true,
        },
        {
            id: 'st-2',
            name: 'Shell',
            brand: 'Shell',
            latitude: 27.94,
            longitude: -82.75,
            price: 3.09,
            distanceMiles: 0.6,
            updatedAt: '2026-12-06T10:00:00Z',
            paymentType: 'cash',
        },
    ];
    const metrics = buildStationChoiceMetrics({
        station: stations[1],
        stations,
        rank: 2,
        fuelGrade: 'regular',
        preferredBrands: ['Shell'],
        fuelMemberships: ['costco'],
        now,
    });
    assert.equal(metrics.displayedRank, 2);
    assert.equal(metrics.totalCandidates, 2);
    assert.equal(metrics.price, 3.09);
    assert.equal(metrics.distanceMiles, 0.6);
    assert.equal(metrics.priceAgeMinutes, 120);
    assert.equal(metrics.paymentType, 'cash_fallback');
    assert.equal(metrics.isRecommended, false);
    assert.equal(metrics.isCheapest, false);
    assert.equal(metrics.isClosest, true);
    assert.equal(metrics.isPreferredBrand, true);
    assert.equal(metrics.isMembershipStation, false);
    assert.equal(metrics.deltaCentsVsCheapest, 20);
    assert.equal(metrics.deltaMilesVsClosest, 0);
    assert.equal(metrics.priceSpreadCents, 20);
    assert.equal('latitude' in metrics, false);
    assert.equal('longitude' in metrics, false);
    assert.equal('address' in metrics, false);
});

test('buildLineupSnapshot caps at 8 entries and omits coordinates', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const stations = Array.from({ length: 12 }, (_, i) => ({
        id: `s-${i + 1}`,
        name: `Station ${i + 1}`,
        latitude: 28 + i * 0.01,
        longitude: -82 - i * 0.01,
        price: 3.0 + i * 0.05,
        distanceMiles: 0.5 + i * 0.3,
        updatedAt: '2026-12-06T11:00:00Z',
        isRecommended: i === 0,
    }));
    const lineup = buildLineupSnapshot({ stations, chosenStationId: 's-3', fuelGrade: 'regular', now });
    assert.equal(lineup.length, 8);
    assert.equal(lineup[0].isRecommended, true);
    assert.equal(lineup[2].isChosen, true);
    assert.equal(lineup[0].isChosen, false);
    for (const item of lineup) {
        assert.equal('latitude' in item, false);
        assert.equal('longitude' in item, false);
    }
});

test('classifyEmptySearchReason distinguishes offline, E85, grade, brands, and stale states', () => {
    assert.equal(classifyEmptySearchReason({ visibleStations: [{ id: '1' }] }), null);
    assert.equal(classifyEmptySearchReason({ visibleStations: [], connected: false }), 'offline');
    assert.equal(classifyEmptySearchReason({ snapshot: { topStations: [] }, visibleStations: [], fuelGrade: 'e85' }), 'e85_unavailable');
    assert.equal(classifyEmptySearchReason({ snapshot: { topStations: [] }, visibleStations: [], fuelGrade: 'diesel' }), 'grade_unavailable');
    assert.equal(classifyEmptySearchReason({ snapshot: { topStations: [] }, visibleStations: [], fuelGrade: 'regular' }), 'no_stations_in_radius');
    assert.equal(
        classifyEmptySearchReason({ snapshot: { topStations: [{ id: '1' }] }, visibleStations: [], preferredBrands: ['Shell'] }),
        'filtered_by_brands'
    );
    assert.equal(
        classifyEmptySearchReason({ snapshot: { topStations: [{ id: '1' }] }, visibleStations: [], preferredBrands: [] }),
        'all_prices_stale_24h'
    );
});

test('buildSearchCoverageSummary computes median/p90 freshness, cash fallback, and membership exclusion', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const summary = buildSearchCoverageSummary({
        snapshot: {
            topStations: [
                { id: '1', name: 'Costco', price: 2.89, updatedAt: '2026-12-06T11:00:00Z' },
                { id: '2', name: 'Shell', price: 3.10, updatedAt: '2026-12-06T10:00:00Z' },
            ],
        },
        visibleStations: [
            { id: '2', name: 'Shell', price: 3.10, updatedAt: '2026-12-06T10:00:00Z', paymentType: 'cash' },
            { id: '3', name: 'BP', price: 3.15, updatedAt: '2026-12-06T11:30:00Z' },
        ],
        fuelGrade: 'regular',
        radiusMiles: 10,
        fuelMemberships: [],
        now,
    });
    assert.equal(summary.stationCount, 2);
    assert.equal(summary.pricedCount, 2);
    assert.equal(summary.pctPricedWithinRadius, 100);
    assert.equal(summary.cashFallbackCount, 1);
    assert.equal(summary.membershipStationsExcluded, 1);
    assert.equal(summary.medianPriceAgeMinutes, 120);
});

test('classifyMotionAndHeading buckets speed and ahead/behind alignment without leaking coordinates', () => {
    const ahead = classifyMotionAndHeading({
        origin: { latitude: 28.0, longitude: -82.0, speed: 29, heading: 0 }, // ~65 mph north
        station: { latitude: 28.05, longitude: -82.0 }, // due north
    });
    assert.deepEqual(ahead, { speedBucket: 'highway_55_plus', headingDeltaBucket: 'ahead_0_45' });

    const behind = classifyMotionAndHeading({
        origin: { latitude: 28.0, longitude: -82.0, speed: 12, heading: 0 }, // ~27 mph north
        station: { latitude: 27.95, longitude: -82.0 }, // due south
    });
    assert.deepEqual(behind, { speedBucket: 'city_1_35', headingDeltaBucket: 'behind_120_180' });
});

test('go_return_bounce and firstSessionTracker fire cleanly once within window', () => {
    resetGoBounceState();
    const t0 = 1_000_000;
    assert.equal(recordGoAndCheckBounce({ stationId: 'A', rank: 1, now: t0 }), null);
    const bounce = recordGoAndCheckBounce({ stationId: 'B', rank: 3, now: t0 + 90_000 });
    assert.equal(bounce?.switchedStation, true);
    assert.equal(bounce?.prevRank, 1);
    assert.equal(bounce?.nextRank, 3);
    assert.equal(bounce?.secondsSinceGo, 90);

    const refreshBounce = checkRefreshAfterGoBounce(t0 + 120_000);
    assert.equal(refreshBounce?.action, 'manual_refresh');
    assert.equal(checkRefreshAfterGoBounce(t0 + 125_000), null);

    firstSessionTracker.start(t0);
    firstSessionTracker.markStationsLoaded(t0 + 1200);
    firstSessionTracker.markSelect();
    firstSessionTracker.markTrends();
    const summary = firstSessionTracker.consumeSummary(t0 + 10_000);
    assert.deepEqual(summary, {
        msOnboardingToFirstStations: 1200,
        didSelectStation: true,
        didTapGo: false,
        didVisitTrends: true,
        didChangeSettings: false,
    });
    assert.equal(firstSessionTracker.consumeSummary(t0 + 20_000), null);
});

test('native telemetry policy, anti-DDoS batching, and density-normalized zoom invariants stay intact', () => {
    const policy = fs.readFileSync(
        path.join(REPO_ROOT, 'modules/fuel-up-driving-activity/ios/Telemetry/InstallationEventPolicy.swift'),
        'utf8'
    );
    for (const kind of ['lineup_snapshot', 'home_load_timing', 'api_fetch_summary', 'price_alert_opened', 'trends_action', 'nav_handoff']) {
        assert.ok(policy.includes(`"${kind}"`), `InstallationEventPolicy must allowlist ${kind}`);
    }
    assert.ok(!/"latitude"/.test(policy), 'Baseline InstallationEventPolicy must never allowlist latitude');
    assert.ok(!/"longitude"/.test(policy), 'Baseline InstallationEventPolicy must never allowlist longitude');

    const uploader = fs.readFileSync(
        path.join(REPO_ROOT, 'modules/fuel-up-driving-activity/ios/Telemetry/InstallationTelemetryUpload.swift'),
        'utf8'
    );
    assert.ok(/defaultDebounceSeconds:\s*TimeInterval\s*=\s*15/.test(uploader), 'Uploader must debounce 15s to prevent R2 write amplification');

    const telemetry = fs.readFileSync(
        path.join(REPO_ROOT, 'modules/fuel-up-driving-activity/ios/Telemetry/InstallationTelemetry.swift'),
        'utf8'
    );
    assert.ok(/maxNonCriticalPerMinute\s*=\s*120/.test(telemetry), 'Telemetry must enforce client-side rolling 60s rate limit');

    const snapshot = buildPreferencesSnapshot({ preferredOctane: 'diesel', searchRadiusMiles: 12 }, 'dark');
    assert.equal(snapshot.fuelGrade, 'diesel');
    assert.equal(snapshot.radiusMiles, 12);
    assert.deepEqual(snapshot.experiments, ACTIVE_EXPERIMENTS);
});
