import { requireOptionalNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';

const nativeModule = Platform.OS === 'ios'
    ? requireOptionalNativeModule('FuelUpMapKitRouting')
    : null;

function createUnavailableError() {
    const error = new Error('FuelUpMapKitRouting is unavailable on this platform.');
    error.code = 'ERR_ROUTE_MODULE_UNAVAILABLE';
    return error;
}

export function isFuelUpMapKitRoutingAvailable() {
    return typeof nativeModule?.getDrivingRouteAsync === 'function';
}

export function canOpenDrivingDirectionsInMaps() {
    return typeof nativeModule?.openDrivingDirectionsInMapsAsync === 'function';
}

export async function getDrivingTimeAsync(origin, destination) {
    return nativeModule?.getDrivingTimeAsync?.(origin, destination) ?? null;
}

export async function getDrivingRouteAsync({ origin, destination }) {
    if (!isFuelUpMapKitRoutingAvailable()) {
        throw createUnavailableError();
    }

    return nativeModule.getDrivingRouteAsync(origin, destination);
}

export async function openDrivingDirectionsInMapsAsync({ destination }) {
    if (typeof nativeModule?.openDrivingDirectionsInMapsAsync !== 'function') {
        throw createUnavailableError();
    }

    return nativeModule.openDrivingDirectionsInMapsAsync(destination);
}

export async function inspectHighwayStationAccessAsync({ origin, speedMph, stations }) {
    if (typeof nativeModule?.inspectHighwayStationAccessAsync !== 'function') {
        return [];
    }

    return nativeModule.inspectHighwayStationAccessAsync(origin, speedMph, stations);
}

export default {
    canOpenDrivingDirectionsInMaps,
    getDrivingRouteAsync,
    inspectHighwayStationAccessAsync,
    isFuelUpMapKitRoutingAvailable,
    openDrivingDirectionsInMapsAsync,
};
