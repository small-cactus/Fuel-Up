import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import Constants from 'expo-constants';
import { getRemoteConfig } from '../lib/remoteConfig';
import { getTelemetryDiagnostics } from '../lib/installationTelemetry';
import { reviewPromptController } from '../lib/reviewPromptEngine';

const APP_VERSION = String(Constants.expoConfig?.version || Constants.nativeAppVersion || '1.0.7');

export default function useReviewPrompt({
    active,
    revealed,
    loaded,
    error,
    unavailable,
    stations,
    preferences,
    highwayActive,
    highwayStationCount,
    speedMph,
    loadMs,
    lastGestureAtRef,
}) {
    const initializedRef = useRef(false);
    const settleTimerRef = useRef(null);

    // Record cold launch & foreground session opens + crash veto check
    useEffect(() => {
        let cancelled = false;
        const onSessionActive = async (isCold) => {
            let previousSessionUnclean = false;
            if (isCold) {
                try {
                    const diag = await getTelemetryDiagnostics();
                    previousSessionUnclean = Boolean(diag?.previousSessionUnclean);
                } catch {
                    previousSessionUnclean = false;
                }
            }
            if (!cancelled) {
                void reviewPromptController.recordSessionOpen({ previousSessionUnclean });
            }
        };

        if (!initializedRef.current) {
            initializedRef.current = true;
            void onSessionActive(true);
        }

        const sub = AppState.addEventListener('change', (next) => {
            if (next === 'active') void onSessionActive(false);
        });
        return () => {
            cancelled = true;
            sub.remove();
        };
    }, []);

    // Keep preference-investment signals synced
    useEffect(() => {
        if (!preferences) return;
        void reviewPromptController.recordPreferencesSnapshot(preferences);
    }, [
        preferences?.priceAlertsEnabled,
        preferences?.preferredOctane,
        preferences?.requiresE85,
        preferences?.fuelMemberships,
        preferences?.preferredBrands,
        preferences?.satelliteView,
    ]);

    // Record clean Highway Corridor experience (prompt itself is strictly deferred until stationary!)
    useEffect(() => {
        if (highwayActive && highwayStationCount >= 3) {
            void reviewPromptController.recordHighwayCorridor({ stationCount: highwayStationCount });
        }
    }, [highwayActive, highwayStationCount]);

    // Calm settle evaluation on Home Map
    useEffect(() => {
        if (settleTimerRef.current) {
            clearTimeout(settleTimerRef.current);
            settleTimerRef.current = null;
        }
        if (!active || !revealed || !loaded || error || unavailable) return;
        if (!Array.isArray(stations) || stations.length === 0) return;

        const cfg = getRemoteConfig()?.reviewPrompt || {};
        const settleDelayMs = Number.isFinite(Number(cfg.settleDelayMs)) ? Number(cfg.settleDelayMs) : 3500;

        settleTimerRef.current = setTimeout(() => {
            const lastGestureMs = Number(lastGestureAtRef?.current || 0);
            const isIdleOnHome = lastGestureMs === 0 || Date.now() - lastGestureMs >= settleDelayMs;
            void reviewPromptController.maybeRequestReview({
                stations,
                loadMs,
                networkHealthy: !unavailable && !error,
                onboardingComplete: Boolean(preferences?.hasCompletedOnboarding),
                locationGranted: true,
                highwayActive: Boolean(highwayActive),
                speedMph: Number.isFinite(Number(speedMph)) ? Number(speedMph) : 0,
                isIdleOnHome,
                appVersion: APP_VERSION,
                fuelGrade: preferences?.preferredOctane || 'regular',
            });
        }, settleDelayMs);

        return () => {
            if (settleTimerRef.current) {
                clearTimeout(settleTimerRef.current);
                settleTimerRef.current = null;
            }
        };
    }, [
        active,
        revealed,
        loaded,
        error,
        unavailable,
        stations,
        loadMs,
        highwayActive,
        speedMph,
        preferences?.hasCompletedOnboarding,
        preferences?.preferredOctane,
        lastGestureAtRef,
    ]);
}
