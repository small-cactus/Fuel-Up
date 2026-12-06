import { Platform } from 'react-native';
import DrivingActivity from '../../modules/fuel-up-driving-activity';
import { getRemoteConfig } from './remoteConfig.js';

export function nativeResearchOwnsTracking() {
    return Platform.OS === 'ios' && DrivingActivity?.ownsBackgroundTracking?.() === true;
}
// Defaults remain observational; server /v1/config can enable either flag on the fly.
export const DRIVING_ALERTS_ENABLED = false;
export const LIVE_ACTIVITIES_ENABLED = false;

export function isDrivingAlertsEnabled() {
    return getRemoteConfig()?.features?.drivingAlertsEnabled === true;
}

export function isLiveActivitiesEnabled() {
    return getRemoteConfig()?.features?.liveActivitiesEnabled === true;
}
