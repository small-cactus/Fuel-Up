const ACTIVE_EXPERIMENTS = ['zoom_overview_all_focus_6k', 'radius_density_v1'];

const BOUNCE_WINDOW_MS = 10 * 60 * 1000;
let lastGoState = null;

const MEMBERSHIP_PATTERNS = [
    { id: 'costco', re: /\bcostco\b/i },
    { id: 'sams', re: /\bsam'?s\s+club\b/i },
    { id: 'bjs', re: /\bbj'?s\b/i },
];

const firstSessionState = {
    active: false,
    onboardingCompletedAt: 0,
    firstStationsAt: 0,
    didSelectStation: false,
    didTapGo: false,
    didVisitTrends: false,
    didChangeSettings: false,
    emitted: false,
};

function normalizeBrand(value) {
    return typeof value === 'string'
        ? value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
        : '';
}

function stationMembershipIds(station) {
    if (!station || typeof station !== 'object') return [];
    if (Array.isArray(station.membershipIds) && station.membershipIds.length) {
        return station.membershipIds.map(String);
    }
    const text = `${station.brand || ''} ${station.name || ''} ${station.stationName || ''}`;
    const ids = [];
    for (const item of MEMBERSHIP_PATTERNS) {
        if (item.re.test(text)) ids.push(item.id);
    }
    return ids;
}

function stationMatchesPreferredBrands(station, preferredBrands) {
    if (!Array.isArray(preferredBrands) || !preferredBrands.length || !station) return false;
    const hay = normalizeBrand(`${station.brand || ''} ${station.name || ''} ${station.stationName || ''}`);
    if (!hay) return false;
    return preferredBrands.some(b => {
        const needle = normalizeBrand(b);
        return needle !== '' && hay.includes(needle);
    });
}

function resolveStationPrice(station, fuelGrade) {
    if (!station || typeof station !== 'object') return null;
    if (Number.isFinite(Number(station.price)) && Number(station.price) > 0) return Number(station.price);
    if (fuelGrade && station.allPrices && Number.isFinite(Number(station.allPrices[fuelGrade]))) {
        return Number(station.allPrices[fuelGrade]);
    }
    return null;
}

function resolvePaymentType(station) {
    if (!station || typeof station !== 'object') return 'credit';
    const raw = String(
        station.paymentType ?? station.priceType ?? station.selectedPriceType ?? ''
    ).toLowerCase();
    if (raw.includes('cash')) return 'cash_fallback';
    if (station.usedCashFallback === true || station.isCashPrice === true) return 'cash_fallback';
    return 'credit';
}

function computePriceAgeMinutes(updatedAt, now = Date.now()) {
    if (updatedAt == null) return null;
    const ms = typeof updatedAt === 'number' ? updatedAt : Date.parse(String(updatedAt));
    if (!Number.isFinite(ms)) return null;
    return Math.max(0, Math.round((now - ms) / 60000));
}

function finiteNumber(value) {
    if (value == null || typeof value === 'boolean') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function round2(value) {
    return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

function buildStationChoiceMetrics({
    station,
    stations = [],
    rank,
    fuelGrade,
    preferredBrands = [],
    now = Date.now(),
} = {}) {
    if (!station || typeof station !== 'object') return {};
    const list = Array.isArray(stations) ? stations : [];
    const price = finiteNumber(resolveStationPrice(station, fuelGrade));
    const distanceMiles = finiteNumber(station.distanceMiles);
    const prices = list
        .map(s => finiteNumber(resolveStationPrice(s, fuelGrade)))
        .filter(p => p !== null && p > 0);
    const distances = list
        .map(s => finiteNumber(s?.distanceMiles))
        .filter(d => d !== null && d >= 0);

    const minPrice = prices.length ? Math.min(...prices) : null;
    const maxPrice = prices.length ? Math.max(...prices) : null;
    const minDistance = distances.length ? Math.min(...distances) : null;

    const isMembershipStation = stationMembershipIds(station).length > 0;
    const isPreferredBrand = stationMatchesPreferredBrands(station, preferredBrands);
    const ageMin = computePriceAgeMinutes(station.updatedAt ?? station.priceUpdatedAt, now);

    const out = {
        totalCandidates: list.length || undefined,
        paymentType: resolvePaymentType(station),
        isRecommended: station.isRecommended === true || rank === 1,
        isPreferredBrand,
        isMembershipStation,
    };
    if (Number.isInteger(rank) && rank > 0) out.displayedRank = rank;
    if (typeof fuelGrade === 'string' && fuelGrade) out.fuelGrade = fuelGrade;
    if (price !== null && price > 0) out.price = round2(price);
    if (distanceMiles !== null && distanceMiles >= 0) out.distanceMiles = round2(distanceMiles);
    if (ageMin !== null) out.priceAgeMinutes = ageMin;
    if (price !== null && minPrice !== null) {
        const deltaCents = Math.round((price - minPrice) * 100);
        out.deltaCentsVsCheapest = deltaCents;
        out.isCheapest = deltaCents <= 0;
    }
    if (minPrice !== null && maxPrice !== null) {
        out.priceSpreadCents = Math.max(0, Math.round((maxPrice - minPrice) * 100));
    }
    if (distanceMiles !== null && minDistance !== null) {
        const deltaMi = round2(Math.max(0, distanceMiles - minDistance));
        out.deltaMilesVsClosest = deltaMi;
        out.isClosest = deltaMi <= 0.05;
    }
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

function buildLineupSnapshot({
    stations = [],
    chosenStationId,
    fuelGrade,
    preferredBrands = [],
    now = Date.now(),
    limit = 8,
} = {}) {
    if (!Array.isArray(stations) || !stations.length) return [];
    const chosenId = chosenStationId != null ? String(chosenStationId) : '';
    const slice = stations.slice(0, Math.min(8, Math.max(1, limit)));
    return slice.map((station, idx) => {
        const price = finiteNumber(resolveStationPrice(station, fuelGrade));
        const distanceMiles = finiteNumber(station?.distanceMiles);
        const ageMin = computePriceAgeMinutes(station?.updatedAt ?? station?.priceUpdatedAt, now);
        const item = {
            rank: idx + 1,
            paymentType: resolvePaymentType(station),
            isPreferredBrand: stationMatchesPreferredBrands(station, preferredBrands),
            isMembership: stationMembershipIds(station).length > 0,
            isChosen: chosenId !== '' && String(station?.id ?? station?.stationId ?? '') === chosenId,
            isRecommended: station?.isRecommended === true || idx === 0,
        };
        if (price !== null && price > 0) item.price = round2(price);
        if (distanceMiles !== null && distanceMiles >= 0) item.distanceMiles = round2(distanceMiles);
        if (ageMin !== null) item.priceAgeMinutes = ageMin;
        return item;
    });
}

function percentile(sorted, p) {
    if (!sorted.length) return null;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
    return sorted[idx];
}

function buildSearchCoverageSummary({
    snapshot,
    visibleStations = [],
    fuelGrade,
    radiusMiles,
    fuelMemberships = [],
    now = Date.now(),
} = {}) {
    const visible = Array.isArray(visibleStations) ? visibleStations : [];
    const rawQuotes = Array.isArray(snapshot?.topStations)
        ? snapshot.topStations
        : Array.isArray(snapshot?.regionalQuotes)
            ? snapshot.regionalQuotes
            : [];
    const ages = visible
        .map(s => computePriceAgeMinutes(s?.updatedAt ?? s?.priceUpdatedAt, now))
        .filter(a => a !== null)
        .sort((a, b) => a - b);
    const pricedCount = visible.filter(s => finiteNumber(s?.price) > 0).length;
    const cashFallbackCount = visible.filter(s => resolvePaymentType(s) === 'cash_fallback').length;
    const membershipVisible = visible.filter(s => stationMembershipIds(s).length > 0).length;
    const membershipSet = new Set(Array.isArray(fuelMemberships) ? fuelMemberships : []);
    const membershipExcluded = rawQuotes.filter(q => {
        const ids = stationMembershipIds(q);
        return ids.length > 0 && !ids.some(id => membershipSet.has(id));
    }).length;
    const staleExcludedCount = Math.max(
        0,
        Number(snapshot?.summary?.staleExcludedCount ?? 0) ||
            rawQuotes.filter(q => {
                const age = computePriceAgeMinutes(q?.updatedAt, now);
                return age !== null && age > 24 * 60;
            }).length
    );
    const duplicateGradeSuppressedCount = Math.max(
        0,
        Number(snapshot?.summary?.duplicateGradeSuppressedCount ?? 0)
    );
    const out = {
        fuelGrade: typeof fuelGrade === 'string' ? fuelGrade : 'regular',
        radiusMiles: finiteNumber(radiusMiles) ?? 10,
        stationCount: visible.length,
        pricedCount,
        pctPricedWithinRadius: visible.length > 0 ? Math.round((pricedCount / visible.length) * 100) : 0,
        staleExcludedCount,
        duplicateGradeSuppressedCount,
        membershipStationsShown: membershipVisible,
        membershipStationsExcluded: membershipExcluded,
        cashFallbackCount,
    };
    const p50 = percentile(ages, 0.5);
    const p90 = percentile(ages, 0.9);
    if (p50 !== null) out.medianPriceAgeMinutes = p50;
    if (p90 !== null) out.p90PriceAgeMinutes = p90;
    return out;
}

function classifyEmptySearchReason({
    snapshot,
    visibleStations = [],
    connected = true,
    fuelGrade = 'regular',
    requiresE85 = false,
    preferredBrands = [],
} = {}) {
    if (Array.isArray(visibleStations) && visibleStations.length > 0) return null;
    if (connected === false) return 'offline';
    const rawCount = Array.isArray(snapshot?.topStations) ? snapshot.topStations.length : 0;
    if (rawCount === 0) {
        if (fuelGrade === 'e85' || requiresE85) return 'e85_unavailable';
        if (fuelGrade !== 'regular') return 'grade_unavailable';
        return 'no_stations_in_radius';
    }
    if (Array.isArray(preferredBrands) && preferredBrands.length > 0) {
        return 'filtered_by_brands';
    }
    return 'all_prices_stale_24h';
}

function bearingDegrees(lat1, lon1, lat2, lon2) {
    const toRad = d => (d * Math.PI) / 180;
    const p1 = toRad(lat1);
    const p2 = toRad(lat2);
    const dLon = toRad(lon2 - lon1);
    const y = Math.sin(dLon) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dLon);
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function classifyMotionAndHeading({ origin, station } = {}) {
    const out = { speedBucket: 'unknown', headingDeltaBucket: 'unknown' };
    const speedMps = finiteNumber(origin?.speed);
    if (speedMps !== null && speedMps >= 0) {
        const mph = speedMps * 2.236936;
        if (mph < 1.5) out.speedBucket = 'stationary';
        else if (mph < 35) out.speedBucket = 'city_1_35';
        else if (mph < 55) out.speedBucket = 'arterial_35_55';
        else out.speedBucket = 'highway_55_plus';
    }
    const course = finiteNumber(origin?.heading ?? origin?.course);
    const oLat = finiteNumber(origin?.latitude);
    const oLon = finiteNumber(origin?.longitude);
    const sLat = finiteNumber(station?.latitude);
    const sLon = finiteNumber(station?.longitude);
    if (course !== null && course >= 0 && oLat !== null && oLon !== null && sLat !== null && sLon !== null) {
        const bearing = bearingDegrees(oLat, oLon, sLat, sLon);
        const diff = Math.abs(((bearing - course + 540) % 360) - 180);
        if (diff <= 45) out.headingDeltaBucket = 'ahead_0_45';
        else if (diff <= 120) out.headingDeltaBucket = 'side_45_120';
        else out.headingDeltaBucket = 'behind_120_180';
    }
    return out;
}

function recordGoAndCheckBounce({ stationId, rank, now = Date.now() } = {}) {
    const id = stationId != null ? String(stationId) : '';
    let bounce = null;
    if (lastGoState && now - lastGoState.at <= BOUNCE_WINDOW_MS && id && id !== lastGoState.stationId) {
        bounce = {
            switchedStation: true,
            prevRank: lastGoState.rank,
            nextRank: rank,
            secondsSinceGo: Math.round((now - lastGoState.at) / 1000),
            action: 'switched_station',
        };
    }
    if (id) lastGoState = { stationId: id, rank: rank || 0, at: now };
    return bounce;
}

function checkRefreshAfterGoBounce(now = Date.now()) {
    if (!lastGoState || now - lastGoState.at > BOUNCE_WINDOW_MS) return null;
    const event = {
        switchedStation: false,
        prevRank: lastGoState.rank,
        secondsSinceGo: Math.round((now - lastGoState.at) / 1000),
        action: 'manual_refresh',
    };
    lastGoState = null;
    return event;
}

function resetGoBounceState() {
    lastGoState = null;
}

function buildPreferencesSnapshot(preferences = {}, themeMode = 'system', experiments = ACTIVE_EXPERIMENTS) {
    return {
        fuelGrade: String(preferences.preferredOctane || 'regular'),
        radiusMiles: Number(preferences.searchRadiusMiles || 10),
        requiresE85: Boolean(preferences.requiresE85),
        navigationApp: String(preferences.navigationApp || 'apple-maps'),
        themeMode: String(themeMode || 'system'),
        mapStyle: preferences.mapStyle,
        satelliteView: preferences.mapStyle === 'satellite' || preferences.mapStyle === 'hybrid',
        priceAlertsEnabled: Boolean(preferences.priceAlertsEnabled),
        brandCount: Array.isArray(preferences.preferredBrands) ? preferences.preferredBrands.length : 0,
        membershipCount: Array.isArray(preferences.fuelMemberships) ? preferences.fuelMemberships.length : 0,
        hasCompletedOnboarding: Boolean(preferences.hasCompletedOnboarding),
        experiments: Array.isArray(experiments) ? experiments.slice(0, 16) : [],
    };
}

const firstSessionTracker = {
    start(now = Date.now()) {
        firstSessionState.active = true;
        firstSessionState.onboardingCompletedAt = now;
        firstSessionState.firstStationsAt = 0;
        firstSessionState.didSelectStation = false;
        firstSessionState.didTapGo = false;
        firstSessionState.didVisitTrends = false;
        firstSessionState.didChangeSettings = false;
        firstSessionState.emitted = false;
    },
    markStationsLoaded(now = Date.now()) {
        if (firstSessionState.active && !firstSessionState.firstStationsAt) {
            firstSessionState.firstStationsAt = now;
        }
    },
    markSelect() { if (firstSessionState.active) firstSessionState.didSelectStation = true; },
    markGo() { if (firstSessionState.active) firstSessionState.didTapGo = true; },
    markTrends() { if (firstSessionState.active) firstSessionState.didVisitTrends = true; },
    markSettings() { if (firstSessionState.active) firstSessionState.didChangeSettings = true; },
    consumeSummary(now = Date.now()) {
        if (!firstSessionState.active || firstSessionState.emitted) return null;
        firstSessionState.emitted = true;
        firstSessionState.active = false;
        const ms = firstSessionState.firstStationsAt > 0
            ? Math.max(0, firstSessionState.firstStationsAt - firstSessionState.onboardingCompletedAt)
            : Math.max(0, now - firstSessionState.onboardingCompletedAt);
        return {
            msOnboardingToFirstStations: ms,
            didSelectStation: firstSessionState.didSelectStation,
            didTapGo: firstSessionState.didTapGo,
            didVisitTrends: firstSessionState.didVisitTrends,
            didChangeSettings: firstSessionState.didChangeSettings,
        };
    },
};

module.exports = {
    ACTIVE_EXPERIMENTS,
    resolvePaymentType,
    computePriceAgeMinutes,
    buildStationChoiceMetrics,
    buildLineupSnapshot,
    buildSearchCoverageSummary,
    classifyEmptySearchReason,
    classifyMotionAndHeading,
    recordGoAndCheckBounce,
    checkRefreshAfterGoBounce,
    resetGoBounceState,
    buildPreferencesSnapshot,
    firstSessionTracker,
};
