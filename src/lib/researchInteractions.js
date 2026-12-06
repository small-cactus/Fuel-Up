import DrivingActivity from '../../modules/fuel-up-driving-activity';
import { getTelemetrySessionId, trackInstallationEvent } from './installationTelemetry';
import { interactionPayload } from './researchInteractionPayload.cjs';

const BASELINE_SAFE_KEYS = [
    'surface', 'gesture', 'phase',
    // Station choice / pricing metrics (relative/scalar only — no coordinates or addresses)
    'totalCandidates', 'price', 'distanceMiles', 'priceAgeMinutes', 'paymentType',
    'isRecommended', 'isCheapest', 'isClosest', 'isPreferredBrand', 'isMembershipStation',
    'deltaCentsVsCheapest', 'deltaMilesVsClosest', 'priceSpreadCents',
    'msFromStationsLoadedToGo', 'uniqueStationsViewed', 'maxRankViewed', 'selectionPath',
    'speedBucket', 'headingDeltaBucket',
    // Map, zoom, pan, cluster UX (non-coordinate metrics only)
    'altitudeMetersStart', 'altitudeMetersEnd', 'altitudeRatio', 'zoomDirection', 'panDeltaMeters',
    'viewportCenterDistanceFromUserMiles', 'exceededSearchRadius',
    'msSinceLastProgrammaticCamera', 'priorCameraMode',
    'wasCluster', 'clusterSize', 'didFocusZoom', 'usedHardZoomFloor', 'focusedAltitudeMeters',
    'fromRank', 'fromAltitudeMeters', 'toAltitudeMeters', 'msInFocusedView',
];

// Native collector is the enrollment authority; tracking failure cannot block Go.
export async function recordResearchInteraction(action, fields = {}) {
    try {
        const payload = interactionPayload(action, fields);
        if (!payload) return false;
        // Installation analytics captures rich product signals without precise coordinates or PII.
        const usage = { action, clientOccurredAt: payload.clientOccurredAt };
        for (const key of BASELINE_SAFE_KEYS) {
            if (fields[key] !== undefined && fields[key] !== null) usage[key] = fields[key];
            else if (payload[key] !== undefined && payload[key] !== null) usage[key] = payload[key];
        }
        if (payload.station?.id) usage.stationId = payload.station.id;
        if (payload.station?.fuelGrade != null) usage.fuelGrade = payload.station.fuelGrade;
        if (payload.station?.displayedRank) usage.displayedRank = payload.station.displayedRank;
        if (usage.price == null && Number.isFinite(payload.station?.price)) usage.price = payload.station.price;
        if (usage.distanceMiles == null && Number.isFinite(payload.station?.distanceMiles)) {
            usage.distanceMiles = Math.round(payload.station.distanceMiles * 100) / 100;
        }
        if (usage.altitudeMetersEnd == null && Number.isFinite(payload.viewport?.distanceMeters)) {
            usage.altitudeMetersEnd = Math.round(payload.viewport.distanceMeters);
        }
        await trackInstallationEvent('ui_action', usage);
        const sessionId = await getTelemetrySessionId();
        if (sessionId) payload.sessionId = sessionId;
        return (await DrivingActivity?.recordResearchInteractionAsync?.(payload)) === true;
    } catch { return false; }
}
