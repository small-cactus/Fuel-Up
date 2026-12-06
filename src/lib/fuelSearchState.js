import { normalizeFuelMemberships } from './fuelMemberships.js';
import { normalizeFuelGrade } from './fuelGrade.js';
import { normalizePreferredBrands } from './stationPreferences.js';

// Preserve the established 2–15 mile setting. Nationwide cache queries now
// search this exact geographic radius, independent of provider search limits.
export const DEFAULT_SEARCH_RADIUS_MILES = 10;
export const WIDE_FUEL_DEFAULT_SEARCH_RADIUS_MILES = 12;
export const MIN_SEARCH_RADIUS_MILES = 2;
export const MAX_SEARCH_RADIUS_MILES = 15;

export function defaultSearchRadiusForFuel({ preferredOctane, fuelGrade, requiresE85 = false } = {}) {
    const grade = normalizeFuelGrade(preferredOctane ?? fuelGrade);
    return grade === 'diesel' || grade === 'e85' || Boolean(requiresE85)
        ? WIDE_FUEL_DEFAULT_SEARCH_RADIUS_MILES
        : DEFAULT_SEARCH_RADIUS_MILES;
}

const EARTH_RADIUS_MILES = 3958.7613;

function haversineMiles(lat1, lon1, lat2, lon2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(a)));
}

function stationDistanceMiles(station, origin) {
    const explicit = toFiniteNumber(station?.distanceMiles);
    if (explicit !== null && explicit >= 0) return explicit;
    const oLat = toFiniteNumber(origin?.latitude);
    const oLon = toFiniteNumber(origin?.longitude);
    const sLat = toFiniteNumber(station?.latitude);
    const sLon = toFiniteNumber(station?.longitude);
    if (oLat === null || oLon === null || sLat === null || sLon === null) return null;
    return haversineMiles(oLat, oLon, sLat, sLon);
}

// Empirically-tuned density-based default radius for onboarding (bounded 6–14 mi):
// Counts stations matching the user's selected fuel grade within 5 mi & 10 mi so
// dense metros open with a crisp 6 mi map (~70-150 stations) while sparse/rural
// areas and rarer fuels (Diesel/E85) automatically widen to 10-14 mi.
export function recommendedSearchRadiusForDensity({
    stations = null,
    origin = null,
    hasInventory = false,
    preferredOctane,
    fuelGrade,
    requiresE85 = false,
} = {}) {
    const fallback = defaultSearchRadiusForFuel({ preferredOctane, fuelGrade, requiresE85 });
    const list = Array.isArray(stations) ? stations : [];
    if (!hasInventory && list.length === 0) return fallback;

    let within5 = 0;
    let within10 = 0;
    let measured = 0;
    for (const station of list) {
        const dist = stationDistanceMiles(station, origin);
        if (dist === null) continue;
        measured += 1;
        if (dist <= 5) within5 += 1;
        if (dist <= 10) within10 += 1;
    }
    if (!hasInventory && measured === 0) return fallback;

    if (within5 >= 45) return 6;
    if (within5 >= 20) return 8;
    if (within5 >= 8) return 10;
    if (within10 < 3) return 14;
    return 12;
}
export const DEFAULT_PREFERRED_PROVIDER = 'gasbuddy';
export const DEFAULT_MINIMUM_RATING = 0;
export const DEFAULT_NAVIGATION_APP = 'apple-maps';
export const SUPPORTED_NAVIGATION_APPS = ['apple-maps', 'google-maps'];
const LOCATION_PRECISION = 2;

function toFiniteNumber(value) {
    if (value == null || typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) return null;
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : null;
}

function toPositiveNumber(value) {
    const numericValue = toFiniteNumber(value);
    return numericValue !== null && numericValue > 0 ? numericValue : null;
}

export function normalizeSearchRadiusMiles(value) {
    const resolvedValue = toPositiveNumber(value) || DEFAULT_SEARCH_RADIUS_MILES;
    const rounded = Math.round(resolvedValue);
    // Clamp to the empirically-validated [MIN, MAX] range so legacy
    // preference values persisted from the old [3, 25] slider snap into
    // the new range (e.g. a stored 25 becomes 15, a stored 1 becomes 2).
    return Math.max(
        MIN_SEARCH_RADIUS_MILES,
        Math.min(MAX_SEARCH_RADIUS_MILES, rounded)
    );
}

export function normalizeMinimumRating(value) {
    return Math.max(0, toFiniteNumber(value) ?? DEFAULT_MINIMUM_RATING);
}

export function normalizePreferredProvider() {
    return DEFAULT_PREFERRED_PROVIDER;
}

export function normalizeNavigationApp(value) {
    const normalizedValue = String(value || DEFAULT_NAVIGATION_APP).trim().toLowerCase();
    return SUPPORTED_NAVIGATION_APPS.includes(normalizedValue)
        ? normalizedValue
        : DEFAULT_NAVIGATION_APP;
}

export function normalizeFuelSearchPreferences(preferences = {}) {
    return {
        searchRadiusMiles: normalizeSearchRadiusMiles(preferences.searchRadiusMiles),
        preferredOctane: normalizeFuelGrade(preferences.preferredOctane),
        preferredProvider: normalizePreferredProvider(preferences.preferredProvider),
        minimumRating: normalizeMinimumRating(preferences.minimumRating),
        navigationApp: normalizeNavigationApp(preferences.navigationApp),
        preferredBrands: normalizePreferredBrands(preferences.preferredBrands),
        fuelMemberships: normalizeFuelMemberships(preferences.fuelMemberships),
        requiresE85: preferences.requiresE85 === true,
    };
}

export function buildFuelSearchCriteriaSignature({
    preferredOctane,
    fuelGrade,
    searchRadiusMiles,
    radiusMiles,
    preferredProvider,
    minimumRating = DEFAULT_MINIMUM_RATING,
    preferredBrands = [],
    fuelMemberships = [],
    requiresE85 = false,
}) {
    return [
        normalizeFuelGrade(preferredOctane || fuelGrade),
        normalizeSearchRadiusMiles(searchRadiusMiles ?? radiusMiles),
        normalizePreferredProvider(preferredProvider),
        normalizeMinimumRating(minimumRating).toFixed(1),
        ...(requiresE85 || normalizePreferredBrands(preferredBrands).length ? [JSON.stringify([requiresE85 === true, normalizePreferredBrands(preferredBrands)])] : []),
        ...(normalizeFuelMemberships(fuelMemberships).length ? [JSON.stringify(normalizeFuelMemberships(fuelMemberships))] : []),
    ].join('|');
}

export function buildFuelSearchLocationKey(origin) {
    const latitude = toFiniteNumber(origin?.latitude);
    const longitude = toFiniteNumber(origin?.longitude);

    if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
        return 'unresolved';
    }

    return `${latitude.toFixed(LOCATION_PRECISION)}:${longitude.toFixed(LOCATION_PRECISION)}`;
}

export function buildFuelSearchRequestKey({
    origin,
    preferredOctane,
    fuelGrade,
    searchRadiusMiles,
    radiusMiles,
    preferredProvider,
    minimumRating = DEFAULT_MINIMUM_RATING,
    preferredBrands = [],
    fuelMemberships = [],
    requiresE85 = false,
}) {
    return [
        buildFuelSearchLocationKey(origin),
        buildFuelSearchCriteriaSignature({
            preferredOctane,
            fuelGrade,
            searchRadiusMiles,
            radiusMiles,
            preferredProvider,
            minimumRating,
            preferredBrands,
            fuelMemberships,
            requiresE85,
        }),
    ].join('|');
}

export function buildResolvedFuelSearchContext({
    origin,
    locationSource = 'device',
    preferredOctane,
    fuelGrade,
    searchRadiusMiles,
    radiusMiles,
    preferredProvider,
    minimumRating = DEFAULT_MINIMUM_RATING,
    preferredBrands = [],
    fuelMemberships = [],
    requiresE85 = false,
}) {
    if (!origin || buildFuelSearchLocationKey(origin) === 'unresolved') {
        return null;
    }

    return {
        latitude: toFiniteNumber(origin.latitude),
        longitude: toFiniteNumber(origin.longitude),
        latitudeDelta: toFiniteNumber(origin.latitudeDelta),
        longitudeDelta: toFiniteNumber(origin.longitudeDelta),
        locationSource: String(locationSource || 'device'),
        criteriaSignature: buildFuelSearchCriteriaSignature({
            preferredOctane,
            fuelGrade,
            searchRadiusMiles,
            radiusMiles,
            preferredProvider,
            minimumRating,
            preferredBrands,
            fuelMemberships,
            requiresE85,
        }),
        requestKey: buildFuelSearchRequestKey({
            origin,
            preferredOctane,
            fuelGrade,
            searchRadiusMiles,
            radiusMiles,
            preferredProvider,
            minimumRating,
            preferredBrands,
            fuelMemberships,
            requiresE85,
        }),
        updatedAt: new Date().toISOString(),
    };
}

export function areFuelSearchRequestsEqual(leftRequestKey, rightRequestKey) {
    return String(leftRequestKey || '') === String(rightRequestKey || '');
}
