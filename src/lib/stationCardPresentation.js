import { resolveQuotePriceForFuelGrade } from './fuelGrade.js';
import { formatCorridorDetails } from './highwayCorridor.js';

// Use the Pro's 402-point portrait canvas as the reference. The short edge
// keeps the proportions stable when the phone rotates or uses Display Zoom.
export function stationCardDeviceScale(width, height) {
    const shortEdge = Math.min(width, height);
    return shortEdge >= 414 ? shortEdge / 402 : 1;
}

export function stationStreetName(address) {
    if (typeof address !== 'string') return null;
    const [line, locality] = address.trim().split(/[,\r\n]/);
    if (!line || /^(?:Nearby fuel station|Unknown|N\/A|\d+)$/i.test(line.trim())) return null;
    // Some providers omit the street and start with the city, followed by the state.
    if (!/\d/.test(line) && /^\s*[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?\s*$/.test(locality ?? '')) return null;
    const street = line.trim().replace(/\s+(?:(?:apt|suite|ste|unit)\.?\s+|#\s*)[\w-]+\s*$/i, '');
    // Keep numbered road names such as "7 Mile Rd" and "42 St".
    if (/^\d+\s+(?:mile\b|(?:st(?:reet)?|ave(?:nue)?|rd|road)\.?(?:\s+[NSEW]{1,2})?$)/i.test(street)) return street;
    return street.replace(/^\d+(?:-\d+)?[A-Za-z]?(?:\s+\d+\/\d+)?\s+/, '') || null;
}

// All station-derived values rendered by the native card are primitive values.
// Keep action data separate: a Go press always resolves the latest raw station.
export function createStationCardPresentation(station, fuelGrade, now, { driveTimeText, relativeTime, t }, driveSeconds) {
    const ageText = station?.updatedAt ? relativeTime(station.updatedAt, now) : null;
    const isCorridor = Number.isFinite(station?.corridorAheadMiles);
    const travelTime = driveTimeText(station?.distanceMiles, station?.expectedTravelTimeSeconds ?? driveSeconds);
    const detailsPrefix = isCorridor
        ? [travelTime, formatCorridorDetails(station, null, t)].filter(Boolean).join(' · ')
        : travelTime;
    return {
        id: station?.id ?? null,
        hasStation: Boolean(station),
        name: station?.name || null,
        streetName: stationStreetName(station?.address),
        price: resolveQuotePriceForFuelGrade(station, fuelGrade),
        rating: Number.isFinite(station?.rating) ? station.rating.toFixed(1) : null,
        details: [detailsPrefix, ageText].filter(Boolean).join(' · '),
        detailsPrefix,
        ageText,
        canNavigate: Number.isFinite(station?.latitude) && Math.abs(station.latitude) <= 90 &&
            Number.isFinite(station?.longitude) && Math.abs(station.longitude) <= 180,
        hasDualPrices: Boolean(station?.dualPrices),
        dualPrimaryLabel: station?.dualPrices?.primaryLabel ?? null,
        dualPrimaryPrice: station?.dualPrices?.primaryPrice ?? null,
        dualE85Price: station?.dualPrices?.e85Price ?? null,
    };
}

export function reuseStationCardPresentation(previous, next) {
    return previous && Object.keys(next).every(key => Object.is(previous[key], next[key])) ? previous : next;
}
