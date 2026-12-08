const EARTH_RADIUS_MILES = 3958.7613;

function toRadians(deg) {
    return (deg * Math.PI) / 180;
}

export function haversineMiles(a, b) {
    const lat1 = Array.isArray(a) ? a[0] : a.latitude;
    const lon1 = Array.isArray(a) ? a[1] : a.longitude;
    const lat2 = Array.isArray(b) ? b[0] : b.latitude;
    const lon2 = Array.isArray(b) ? b[1] : b.longitude;
    const dLat = toRadians(lat2 - lat1);
    const dLon = toRadians(lon2 - lon1);
    const sinLat = Math.sin(dLat / 2);
    const sinLon = Math.sin(dLon / 2);
    const h = sinLat * sinLat + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * sinLon * sinLon;
    return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function computePolylineCumulativeMiles(polyline) {
    if (!Array.isArray(polyline) || polyline.length === 0) return [];
    const cum = [0];
    for (let i = 1; i < polyline.length; i++) {
        cum.push(cum[i - 1] + haversineMiles(polyline[i - 1], polyline[i]));
    }
    return cum;
}

export function projectPointOntoPolyline(point, polyline, precomputedCumMiles = null) {
    if (!point || !Array.isArray(polyline) || polyline.length < 2) {
        return { alongMiles: 0, offRouteMiles: Infinity, totalLengthMiles: 0 };
    }
    const lat = Array.isArray(point) ? point[0] : point.latitude;
    const lon = Array.isArray(point) ? point[1] : point.longitude;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return { alongMiles: 0, offRouteMiles: Infinity, totalLengthMiles: 0 };
    }

    const cumMiles = precomputedCumMiles || computePolylineCumulativeMiles(polyline);
    const cosLat = Math.max(0.05, Math.cos(toRadians(lat)));
    let bestOff = Infinity;
    let bestAlong = 0;

    for (let i = 0; i < polyline.length - 1; i++) {
        const a = polyline[i];
        const b = polyline[i + 1];
        const latA = Array.isArray(a) ? a[0] : a.latitude;
        const lonA = Array.isArray(a) ? a[1] : a.longitude;
        const latB = Array.isArray(b) ? b[0] : b.latitude;
        const lonB = Array.isArray(b) ? b[1] : b.longitude;

        const ax = (lonA - lon) * 69.172 * cosLat;
        const ay = (latA - lat) * 69.054;
        const bx = (lonB - lon) * 69.172 * cosLat;
        const by = (latB - lat) * 69.054;
        const dx = bx - ax;
        const dy = by - ay;
        const lenSq = dx * dx + dy * dy;
        const t = lenSq > 1e-9 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq)) : 0;
        const px = ax + t * dx;
        const py = ay + t * dy;
        const dist = Math.hypot(px, py);
        if (dist < bestOff) {
            bestOff = dist;
            bestAlong = cumMiles[i] + t * (cumMiles[i + 1] - cumMiles[i]);
        }
    }

    return {
        alongMiles: Number(bestAlong.toFixed(2)),
        offRouteMiles: Number(bestOff.toFixed(2)),
        totalLengthMiles: Number((cumMiles[cumMiles.length - 1] || 0).toFixed(2)),
    };
}

// Minimum ahead distance needed at highway speed for ~35 seconds of safe lane change & exit ramp prep.
export function minSafeExitLeadMiles(speedMph = 60) {
    const safeSpeed = Number.isFinite(speedMph) ? Math.max(35, Math.min(85, speedMph)) : 60;
    return Number(Math.max(0.55, (safeSpeed * 35) / 3600).toFixed(2));
}

export function classifyStationReachability({ alongMiles, offRouteMiles, speedMph = 60, accessInfo = null }) {
    if (accessInfo && (accessInfo.reachability === 'passed' || accessInfo.reachability === 'approaching' || accessInfo.reachability === 'reachable')) {
        return accessInfo.reachability;
    }
    if (!Number.isFinite(alongMiles) || alongMiles < 0.2) {
        return 'passed';
    }
    if (accessInfo?.hasUTurn || (Number.isFinite(accessInfo?.backtrackMiles) && accessInfo.backtrackMiles > 1.35)) {
        return 'passed';
    }
    const lead = minSafeExitLeadMiles(speedMph);
    const effectiveExitDist = Number.isFinite(accessInfo?.exitDistanceMiles) ? accessInfo.exitDistanceMiles : alongMiles;
    if (effectiveExitDist < 0.2) return 'passed';
    if (effectiveExitDist < lead) return 'approaching';
    // Stations right beside the start of the polyline with huge off-route angle are usually already past the ramp.
    if (alongMiles < 0.35 && Number.isFinite(offRouteMiles) && offRouteMiles > 0.6) return 'passed';
    return 'reachable';
}

// Empirically tuned across 12 US highways (urban dense I-275/I-95 -> suburban I-40 ->
// scenic I-280 -> mountain I-70 -> rural plains I-90/I-80 -> Mojave desert I-15).
// Tightens urban corridors so the map stays crisp & readable, and expands automatically
// in sparse rural/mountain stretches so drivers always see real reachable stops ahead.
export const ADAPTIVE_CORRIDOR_TIERS = [
    { horizonMiles: 8, bufferMiles: 1.0 },
    { horizonMiles: 10, bufferMiles: 1.25 },
    { horizonMiles: 12, bufferMiles: 1.5 },
    { horizonMiles: 16, bufferMiles: 1.75 },
    { horizonMiles: 22, bufferMiles: 2.5 },
    { horizonMiles: 28, bufferMiles: 3.5 },
];

export function chooseAdaptiveCorridorWindow(
    candidates,
    { userRadiusMiles = null, maxCorridorMiles = 28, minDesiredStations = 8 } = {}
) {
    const startHorizon = Number.isFinite(userRadiusMiles) && userRadiusMiles > 0
        ? Math.max(8, Math.min(14, userRadiusMiles))
        : 8;
    const capHorizon = Number.isFinite(maxCorridorMiles) && maxCorridorMiles > 0
        ? Math.max(8, Math.min(28, maxCorridorMiles))
        : 28;

    let selected = ADAPTIVE_CORRIDOR_TIERS[ADAPTIVE_CORRIDOR_TIERS.length - 1];
    for (const tier of ADAPTIVE_CORRIDOR_TIERS) {
        if (tier.horizonMiles < startHorizon) continue;
        const effectiveH = Math.min(tier.horizonMiles, capHorizon);
        const count = candidates.filter(
            (c) => c.corridorAheadMiles <= effectiveH && c.corridorOffRouteMiles <= tier.bufferMiles
        ).length;
        selected = { horizonMiles: Number(effectiveH.toFixed(1)), bufferMiles: tier.bufferMiles };
        if (count >= minDesiredStations || tier.horizonMiles >= capHorizon) {
            return selected;
        }
    }
    return {
        horizonMiles: Number(Math.min(selected.horizonMiles, capHorizon).toFixed(1)),
        bufferMiles: selected.bufferMiles,
    };
}

export function chooseAdaptiveCorridorBuffer(
    candidates,
    { tightBufferMiles = 1.5, mediumBufferMiles = 2.5, maxBufferMiles = 3.5, minDesiredStations = 5 } = {}
) {
    const tiers = [tightBufferMiles, mediumBufferMiles, maxBufferMiles];
    for (const tier of tiers) {
        const count = candidates.filter(c => c.corridorOffRouteMiles <= tier).length;
        if (count >= minDesiredStations) return tier;
    }
    return maxBufferMiles;
}

export function scoreAndFilterCorridorStations(
    stations,
    corridor,
    accessById = null,
    {
        preferredBrands = [],
        userRadiusMiles = null,
        maxBufferMiles = 3.5,
        minDesiredStations = 8,
    } = {}
) {
    if (!Array.isArray(stations) || stations.length === 0 || !corridor?.polyline || corridor.polyline.length < 2) {
        return [];
    }
    const cumMiles = computePolylineCumulativeMiles(corridor.polyline);
    const corridorLen = cumMiles[cumMiles.length - 1] || corridor.corridorLengthMiles || 16;
    const speedMph = Number.isFinite(corridor.speedMph) ? corridor.speedMph : 60;
    const brandSet = new Set((preferredBrands || []).map(b => String(b || '').trim().toLowerCase()).filter(Boolean));
    const lookupAccess = (id) => {
        if (!accessById) return null;
        if (accessById instanceof Map) return accessById.get(String(id)) || null;
        return accessById[String(id)] || null;
    };

    const projected = [];
    for (const station of stations) {
        if (!station || !Number.isFinite(station.latitude) || !Number.isFinite(station.longitude)) continue;
        const proj = projectPointOntoPolyline(station, corridor.polyline, cumMiles);
        if (proj.offRouteMiles > maxBufferMiles) continue;
        if (proj.alongMiles > corridorLen + 0.5) continue;

        const access = lookupAccess(station.id);
        const reachability = classifyStationReachability({
            alongMiles: proj.alongMiles,
            offRouteMiles: proj.offRouteMiles,
            speedMph,
            accessInfo: access,
        });
        if (reachability === 'passed') continue;

        projected.push({
            ...station,
            expectedTravelTimeSeconds: access?.expectedTravelTimeSeconds ?? station.expectedTravelTimeSeconds,
            corridorAheadMiles: proj.alongMiles,
            corridorOffRouteMiles: proj.offRouteMiles,
            corridorExitLabel: access?.exitLabel || null,
            corridorExitDistanceMiles: Number.isFinite(access?.exitDistanceMiles) ? access.exitDistanceMiles : null,
            corridorDetourMinutes: Number.isFinite(access?.detourMinutes) ? access.detourMinutes : null,
            corridorRouteMiles: Number.isFinite(access?.routeDistanceMiles) ? access.routeDistanceMiles : null,
            corridorReachability: reachability,
            corridorRoadName: corridor.roadName || 'Highway',
            distanceMiles: Number.isFinite(access?.routeDistanceMiles)
                ? access.routeDistanceMiles
                : Number((proj.alongMiles + proj.offRouteMiles).toFixed(2)),
        });
    }

    const windowSpec = chooseAdaptiveCorridorWindow(projected, {
        userRadiusMiles,
        maxCorridorMiles: corridorLen,
        minDesiredStations,
    });

    const filtered = projected.filter(
        (s) => s.corridorAheadMiles <= windowSpec.horizonMiles + 0.25 && s.corridorOffRouteMiles <= windowSpec.bufferMiles
    );

    // Highway ranking: cheapest fuel adjusted for off-highway detour friction & tight-exit penalty.
    const scoreOf = (station) => {
        const basePrice = Number.isFinite(station.price) && station.price > 0 ? station.price : 99;
        const offRoutePenalty = station.corridorOffRouteMiles * 0.045;
        const detourPenalty = Number.isFinite(station.corridorDetourMinutes)
            ? Math.max(0, station.corridorDetourMinutes) * 0.015
            : 0;
        const tightExitPenalty = station.corridorReachability === 'approaching' ? 0.06 : 0;
        const brandKey = String(station.brand || station.name || '').trim().toLowerCase();
        const brandBonus = brandSet.size > 0 && [...brandSet].some(b => brandKey.includes(b)) ? -0.02 : 0;
        return basePrice + offRoutePenalty + detourPenalty + tightExitPenalty + brandBonus;
    };

    filtered.sort((a, b) => {
        const diff = scoreOf(a) - scoreOf(b);
        if (Math.abs(diff) > 0.004) return diff;
        if (a.price !== b.price) return a.price - b.price;
        return a.corridorAheadMiles - b.corridorAheadMiles;
    });

    return filtered.map((station, index) => ({
        ...station,
        corridorHorizonMiles: windowSpec.horizonMiles,
        corridorBufferMiles: windowSpec.bufferMiles,
        isRecommended: index === 0,
    }));
}

function defaultCorridorTranslate(template, values = {}) {
    return String(template).replace(/\{(\w+)\}/g, (_, k) => (values[k] == null ? '' : String(values[k])));
}

export function formatCorridorDetails(station, ageText, translate = defaultCorridorTranslate) {
    if (!station || !Number.isFinite(station.corridorAheadMiles)) return null;
    const tr = typeof translate === 'function' ? translate : defaultCorridorTranslate;
    const parts = [];
    const aheadText = station.corridorAheadMiles < 0.15
        ? tr('Next exit')
        : tr('{miles} mi ahead', { miles: station.corridorAheadMiles.toFixed(1) });
    parts.push(aheadText);

    if (station.corridorReachability === 'approaching') {
        parts.push(tr('Next exit · tight'));
    }

    if (station.corridorExitLabel) {
        parts.push(station.corridorExitLabel);
    } else if (Number.isFinite(station.corridorOffRouteMiles)) {
        parts.push(
            station.corridorOffRouteMiles <= 0.25
                ? tr('Right off hwy')
                : tr('{miles} mi off hwy', { miles: station.corridorOffRouteMiles.toFixed(1) })
        );
    }

    if (Number.isFinite(station.corridorDetourMinutes) && station.corridorDetourMinutes > 0) {
        parts.push(tr('+{minutes} min', { minutes: station.corridorDetourMinutes }));
    }

    if (ageText) parts.push(ageText);
    return parts.join(' · ');
}
