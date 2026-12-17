import { Platform } from 'react-native';
import { getFuelGradeMeta } from './fuelGrade';
import { getRemoteConfig } from './remoteConfig';

const { stationWordmark } = require('./stationWordmark.cjs');

let cachedNativeModule;
let lastPublishedSignature = '';

function getNativeWidgetBridge() {
    if (cachedNativeModule !== undefined) return cachedNativeModule;
    if (Platform.OS !== 'ios') {
        cachedNativeModule = null;
        return null;
    }
    try {
        const mod = require('../../modules/fuel-up-map-kit-routing');
        cachedNativeModule = mod?.default || mod || null;
    } catch {
        cachedNativeModule = null;
    }
    return cachedNativeModule;
}

function extractStreet(address) {
    if (!address || typeof address !== 'string') return '';
    return address.split(',')[0].trim().slice(0, 60);
}

export function buildWidgetSnapshotPayload({ origin, stations, fuelGrade = 'regular', radiusMiles = 10, now = new Date() }) {
    const grade = String(fuelGrade || 'regular').toLowerCase();
    const priced = (Array.isArray(stations) ? stations : [])
        .filter((s) => s && s.id && Number.isFinite(Number(s.price)) && Number(s.price) > 0)
        .filter((s) => !s.fuelType || String(s.fuelType).toLowerCase() === grade)
        .slice(0, 3)
        .map((s) => ({
            id: String(s.id),
            name: String(s.name || s.stationName || 'Gas Station').slice(0, 48),
            wordmark: stationWordmark(s) || null,
            rating: Number.isFinite(Number(s.rating)) && Number(s.rating) > 0 ? Number(Number(s.rating).toFixed(1)) : null,
            price: Number(Number(s.price).toFixed(2)),
            distanceMiles: Number.isFinite(Number(s.distanceMiles)) ? Number(Number(s.distanceMiles).toFixed(1)) : null,
            street: extractStreet(s.street || s.address || ''),
            updatedAt: s.updatedAt || null,
        }));

    if (priced.length === 0) return null;

    const meta = getFuelGradeMeta(grade);
    const label = meta?.label || 'Regular';
    const octane = meta?.octane && meta.octane !== label ? `${label} ${meta.octane}` : label;
    const remoteCfg = getRemoteConfig();
    return {
        updatedAt: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
        fuelGrade: grade,
        fuelLabel: label,
        fuelDetail: octane,
        radiusMiles: Number(radiusMiles) || 10,
        latitude: Number.isFinite(Number(origin?.latitude)) ? Number(origin.latitude) : null,
        longitude: Number.isFinite(Number(origin?.longitude)) ? Number(origin.longitude) : null,
        apiBaseUrl: remoteCfg?.apiBaseUrl || 'https://fuel-up-api-alpha.antmannacho.workers.dev',
        stations: priced,
    };
}

export async function syncCheapestGasWidgetSnapshot({ origin, stations, fuelGrade, radiusMiles }) {
    if (Platform.OS !== 'ios') return false;
    const payload = buildWidgetSnapshotPayload({ origin, stations, fuelGrade, radiusMiles });
    if (!payload) return false;

    const sig = JSON.stringify({
        fuelGrade: payload.fuelGrade,
        radiusMiles: payload.radiusMiles,
        stations: payload.stations.map((s) => [s.id, s.wordmark, s.price, s.distanceMiles]),
    });
    if (sig === lastPublishedSignature) return false;

    const bridge = getNativeWidgetBridge();
    if (typeof bridge?.updateWidgetSnapshotAsync !== 'function') return false;

    try {
        await bridge.updateWidgetSnapshotAsync(JSON.stringify(payload));
        lastPublishedSignature = sig;
        return true;
    } catch {
        return false;
    }
}
