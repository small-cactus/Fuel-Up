import test from 'node:test';
import assert from 'node:assert/strict';
import {
    chooseAdaptiveCorridorBuffer,
    chooseAdaptiveCorridorWindow,
    classifyStationReachability,
    formatCorridorDetails,
    minSafeExitLeadMiles,
    projectPointOntoPolyline,
    scoreAndFilterCorridorStations,
} from '../src/lib/highwayCorridor.js';
import { createStationCardPresentation } from '../src/lib/stationCardPresentation.js';

// Curved I-280 style polyline heading SE then E across ~7.5 miles
const CURVED_I280 = [
    [37.345, -122.075],
    [37.335, -122.040],
    [37.330, -122.005],
    [37.326, -121.965],
    [37.326, -121.925],
];

test('projectPointOntoPolyline tracks along-route and off-route distances along curved highway', () => {
    const midStation = { latitude: 37.328, longitude: -122.005 };
    const proj = projectPointOntoPolyline(midStation, CURVED_I280);
    assert.ok(proj.alongMiles > 3.5 && proj.alongMiles < 4.5, `expected ~4 mi along, got ${proj.alongMiles}`);
    assert.ok(proj.offRouteMiles < 0.2, `expected <0.2 mi off route, got ${proj.offRouteMiles}`);
    assert.ok(proj.totalLengthMiles > 7.5 && proj.totalLengthMiles < 9.5);
});

test('minSafeExitLeadMiles scales with highway speed', () => {
    assert.equal(minSafeExitLeadMiles(45), 0.55);
    assert.ok(minSafeExitLeadMiles(70) > 0.65);
    assert.ok(minSafeExitLeadMiles(75) > minSafeExitLeadMiles(60));
});

test('classifyStationReachability rejects passed, U-turn, and high-backtrack stations and flags approaching exits', () => {
    assert.equal(classifyStationReachability({ alongMiles: 0.1, offRouteMiles: 0.2, speedMph: 65 }), 'passed');
    assert.equal(
        classifyStationReachability({
            alongMiles: 3.0,
            offRouteMiles: 0.4,
            speedMph: 65,
            accessInfo: { hasUTurn: true, backtrackMiles: 0.2 },
        }),
        'passed'
    );
    assert.equal(
        classifyStationReachability({
            alongMiles: 3.0,
            offRouteMiles: 0.4,
            speedMph: 65,
            accessInfo: { hasUTurn: false, backtrackMiles: 1.8 },
        }),
        'passed'
    );
    assert.equal(
        classifyStationReachability({ alongMiles: 0.45, offRouteMiles: 0.2, speedMph: 65 }),
        'approaching'
    );
    assert.equal(
        classifyStationReachability({ alongMiles: 3.5, offRouteMiles: 0.3, speedMph: 65 }),
        'reachable'
    );
});

test('chooseAdaptiveCorridorBuffer keeps tight 1.5 mi corridor in dense areas and widens in rural corridors', () => {
    const dense = Array.from({ length: 6 }, (_, i) => ({ corridorOffRouteMiles: 0.2 + i * 0.15 }));
    assert.equal(chooseAdaptiveCorridorBuffer(dense), 1.5);

    const sparse = [
        { corridorOffRouteMiles: 0.5 },
        { corridorOffRouteMiles: 1.8 },
        { corridorOffRouteMiles: 2.1 },
        { corridorOffRouteMiles: 2.2 },
        { corridorOffRouteMiles: 2.4 },
    ];
    assert.equal(chooseAdaptiveCorridorBuffer(sparse), 2.5);

    const verySparse = [{ corridorOffRouteMiles: 0.8 }, { corridorOffRouteMiles: 3.1 }];
    assert.equal(chooseAdaptiveCorridorBuffer(verySparse), 3.5);
});

test('scoreAndFilterCorridorStations removes passed/off-route stations, ranks by detour-adjusted price, and attaches exit details', () => {
    const corridor = {
        active: true,
        roadName: 'I-280 S',
        speedMph: 65,
        corridorLengthMiles: 8.5,
        polyline: CURVED_I280,
    };

    const stations = [
        // Behind/passed station at start of polyline
        { id: 'behind', name: 'Passed Shell', latitude: 37.3455, longitude: -122.0755, price: 3.89, updatedAt: '2026-12-06T11:50:00Z' },
        // Cheap station right off Exit 11
        { id: 'exit11', name: 'Arco De Anza', latitude: 37.329, longitude: -122.005, price: 4.19, updatedAt: '2026-12-06T11:50:00Z' },
        // Slightly cheaper nominal price ($4.15) but 2.2 mi off highway + 5 min detour -> should rank behind exit11!
        { id: 'far-detour', name: 'Detour Mart', latitude: 37.358, longitude: -122.005, price: 4.15, updatedAt: '2026-12-06T11:50:00Z' },
        // Expensive station right on highway
        { id: 'pricy', name: 'Chevron', latitude: 37.326, longitude: -121.965, price: 4.79, updatedAt: '2026-12-06T11:50:00Z' },
        // U-turn trap verified by MKDirections
        { id: 'uturn-trap', name: 'Opposite Side', latitude: 37.334, longitude: -122.040, price: 3.95, updatedAt: '2026-12-06T11:50:00Z' },
        // Way outside 3.5 mi corridor
        { id: 'way-far', name: 'Way Far Gas', latitude: 37.44, longitude: -122.005, price: 3.50, updatedAt: '2026-12-06T11:50:00Z' },
    ];

    const accessById = {
        exit11: {
            id: 'exit11',
            exitLabel: 'Exit 11 · De Anza Blvd',
            exitDistanceMiles: 3.9,
            routeDistanceMiles: 4.1,
            detourMinutes: 1,
            backtrackMiles: 0.1,
            reachability: 'reachable',
            hasUTurn: false,
        },
        'far-detour': {
            id: 'far-detour',
            exitLabel: 'Exit 11 · De Anza Blvd',
            exitDistanceMiles: 3.9,
            routeDistanceMiles: 6.4,
            detourMinutes: 6,
            backtrackMiles: 0.2,
            reachability: 'reachable',
            hasUTurn: false,
        },
        'uturn-trap': {
            id: 'uturn-trap',
            exitLabel: 'Exit 12 · Foothill',
            exitDistanceMiles: 1.9,
            routeDistanceMiles: 4.9,
            detourMinutes: 7,
            backtrackMiles: 2.1,
            reachability: 'passed',
            hasUTurn: true,
        },
    };

    const ranked = scoreAndFilterCorridorStations(stations, corridor, accessById);
    const ids = ranked.map((s) => s.id);
    assert.ok(!ids.includes('behind'), 'passed station must be excluded');
    assert.ok(!ids.includes('uturn-trap'), 'U-turn / backtrack trap must be excluded');
    assert.ok(!ids.includes('way-far'), 'far off-corridor station must be excluded');
    assert.equal(ranked[0].id, 'exit11', 'right-off-exit station should beat 6-min detour station');
    assert.equal(ranked[0].isRecommended, true);
    assert.equal(ranked[0].corridorExitLabel, 'Exit 11 · De Anza Blvd');

    const card = createStationCardPresentation(ranked[0], 'regular', Date.parse('2026-12-06T12:00:00Z'), {
        driveTimeText: () => '8 min away',
        relativeTime: () => '10m ago',
    });
    assert.match(card.details, /^8 min away · .*mi ahead/);
    assert.match(card.details, /Exit 11 · De Anza Blvd/);
    assert.match(card.details, /\+1 min/);
    assert.match(card.details, /10m ago/);
});

test('chooseAdaptiveCorridorWindow scales cleanly from urban I-275 (8 mi) to suburban (12 mi) to rural/mountain (22-28 mi)', () => {
    const urban = Array.from({ length: 10 }, (_, i) => ({
        corridorAheadMiles: 1.0 + i * 0.65,
        corridorOffRouteMiles: 0.35,
    }));
    assert.deepEqual(chooseAdaptiveCorridorWindow(urban, { userRadiusMiles: 6, maxCorridorMiles: 25 }), {
        horizonMiles: 8,
        bufferMiles: 1.0,
    });

    const suburban = Array.from({ length: 9 }, (_, i) => ({
        corridorAheadMiles: 1.5 + i * 1.45,
        corridorOffRouteMiles: 1.35,
    }));
    assert.deepEqual(chooseAdaptiveCorridorWindow(suburban, { userRadiusMiles: 8, maxCorridorMiles: 25 }), {
        horizonMiles: 12,
        bufferMiles: 1.5,
    });

    const rural = [
        { corridorAheadMiles: 4.0, corridorOffRouteMiles: 0.8 },
        { corridorAheadMiles: 14.0, corridorOffRouteMiles: 1.6 },
        { corridorAheadMiles: 24.0, corridorOffRouteMiles: 2.8 },
    ];
    assert.deepEqual(chooseAdaptiveCorridorWindow(rural, { userRadiusMiles: 8, maxCorridorMiles: 28 }), {
        horizonMiles: 28,
        bufferMiles: 3.5,
    });
});

test('formatCorridorDetails highlights tight approaching exits clearly', () => {
    const line = formatCorridorDetails(
        {
            corridorAheadMiles: 0.45,
            corridorOffRouteMiles: 0.2,
            corridorExitLabel: 'Exit 14 · Foothill Blvd',
            corridorDetourMinutes: 1,
            corridorReachability: 'approaching',
        },
        '5m ago'
    );
    assert.equal(line, '0.5 mi ahead · Next exit · tight · Exit 14 · Foothill Blvd · +1 min · 5m ago');
});
