let cachedDrivingActivity;
function getDrivingActivity() {
    if (cachedDrivingActivity !== undefined) return cachedDrivingActivity;
    try {
        const mod = require('../../modules/fuel-up-driving-activity');
        cachedDrivingActivity = mod?.default || mod || null;
    } catch {
        cachedDrivingActivity = null;
    }
    return cachedDrivingActivity;
}

async function trackInstallationEvent(kind, fields = {}) {
    try { await getDrivingActivity()?.recordInstallationEventAsync?.(kind, fields); }
    catch { /* Product telemetry never prevents the user's action. */ }
}

async function setTelemetryPreferences(preferences = {}) {
    try { await getDrivingActivity()?.setTelemetryPreferencesAsync?.(preferences); }
    catch { /* Non-fatal telemetry snapshot update. */ }
}

async function getTelemetrySessionId() {
    try { return (await getDrivingActivity()?.getTelemetrySessionIdAsync?.()) || null; }
    catch { return null; }
}

async function flushTelemetry() {
    try { await getDrivingActivity()?.flushTelemetryAsync?.(); }
    catch { /* Non-fatal flush request. */ }
}

async function getTelemetryDiagnostics() {
    try { return (await getDrivingActivity()?.getTelemetryDiagnosticsAsync?.()) || null; }
    catch { return null; }
}

module.exports = {
    trackInstallationEvent,
    setTelemetryPreferences,
    getTelemetrySessionId,
    flushTelemetry,
    getTelemetryDiagnostics,
};
