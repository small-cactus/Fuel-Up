import { onboardingHandoff } from '../../lib/onboardingHandoff';
import useNetworkStatus from '../../lib/useNetworkStatus';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Location from 'expo-location';
import { AppState } from 'react-native';
import { useAppState } from '../../AppStateContext';
import { usePreferences } from '../../PreferencesContext';
import { getLastDeviceLocationRegion } from '../../lib/deviceLocationCache';
import { flushCachedEntry, getCachedFuelPriceSnapshot, refreshFuelPriceSnapshot } from '../../services/fuel';
import { buildLabStations } from './stationCardModel';
import { buildResolvedFuelSearchContext } from '../../lib/fuelSearchState';
import { localizeStationSnapshot, stationContinuityKey, stationExpiryDelay } from './stationContinuity';
import { trackInstallationEvent } from '../../lib/installationTelemetry';
import { reviewPromptController } from '../../lib/reviewPromptEngine';
import { buildSearchCoverageSummary, classifyEmptySearchReason } from '../../lib/productTelemetry';
import { syncCheapestGasWidgetSnapshot } from '../../lib/widgetSnapshotSync';

const PROCESS_LAUNCH_MS = Date.now();
let hasEmittedColdHomeLoad = false;

// Data crosses the bridge once per search. The Swift view owns all camera and
// animation work. The five-minute DB refresh never drives animation frames.
export default function useClusterLabStations(active) {
    const { recoveryGeneration, connected } = useNetworkStatus();
    const { resolvedFuelSearchContext, manualLocationOverride, fuelResetToken, setResolvedFuelSearchContext } = useAppState();
    const { preferences, fuelSearchCriteriaSignature } = usePreferences();
    const [result, setResult] = useState(null);
    const [mapOrigin, setMapOrigin] = useState(null);
    const committedSnapshot = useRef(null);
    const lastCoverageSignatureRef = useRef('');
    const lastEmptySignatureRef = useRef('');
    const lastResetTokenRef = useRef(fuelResetToken);
    const prevPricesBeforeResetRef = useRef(new Map());
    const lastLoadMsRef = useRef(0);
    const latitude = manualLocationOverride?.latitude ?? resolvedFuelSearchContext?.latitude;
    const longitude = manualLocationOverride?.longitude ?? resolvedFuelSearchContext?.longitude;
    const fuelType = preferences.preferredOctane;
    const radiusMiles = preferences.searchRadiusMiles;
    const preferredProvider = preferences.preferredProvider;
    const minimumRating = preferences.minimumRating;
    const requiresE85 = Boolean(preferences.requiresE85);
    const criteria = [fuelType, radiusMiles, preferredProvider, requiresE85, minimumRating, fuelSearchCriteriaSignature, fuelResetToken, preferences.preferredBrands, preferences.fuelMemberships];
    const scope = JSON.stringify([latitude, longitude, ...criteria]);
    const continuityKey = stationContinuityKey({ criteria, manualLocation: manualLocationOverride,
        locationSource: resolvedFuelSearchContext?.locationSource, latitude, longitude });
    const project = useCallback((origin, snapshot, e85Snapshot) => buildLabStations(
        localizeStationSnapshot(snapshot, origin),
        { origin, radiusMiles, minimumRating, fuelGrade: fuelType, requiresE85,
            preferredBrands: preferences.preferredBrands, fuelMemberships: preferences.fuelMemberships },
        localizeStationSnapshot(e85Snapshot, origin)),
    [radiusMiles, minimumRating, fuelType, requiresE85, preferences.preferredBrands, preferences.fuelMemberships]);


    useEffect(() => {
        if (!active) return;
        let cancelled = false;
        let refreshing = false;
        let expiryTimer;
        const scheduleExpiry = (origin, snapshot, e85Snapshot, stations) => {
            clearTimeout(expiryTimer);
            const delay = stationExpiryDelay(stations);
            if (delay !== null) {
                // Kept independently of cache/network completion: movement and
                // an offline refresh must not extend a reported price's lifetime.
                expiryTimer = setTimeout(() => publish(origin, snapshot, e85Snapshot), delay);
            }
        };
        const publish = (origin, snapshot, e85Snapshot) => {
            if (cancelled) return [];
            const stations = project(origin, snapshot, e85Snapshot);
            const next = { scope, continuityKey, origin: { latitude: origin.latitude, longitude: origin.longitude },
                snapshot, e85Snapshot, stations, loaded: true };
            committedSnapshot.current = next;
            setResult(next);
            scheduleExpiry(origin, snapshot, e85Snapshot, stations);
            void syncCheapestGasWidgetSnapshot({ origin, stations, fuelGrade: fuelType, radiusMiles });
            return stations;
        };
        const getRetained = () => committedSnapshot.current?.continuityKey === continuityKey
            ? committedSnapshot.current : null;
        const retained = getRetained();
        if (retained) {
            const origin = Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : retained.origin;
            scheduleExpiry(origin, retained.snapshot, retained.e85Snapshot, project(origin, retained.snapshot, retained.e85Snapshot));
        } else if (committedSnapshot.current) {
            // A later return to an old setting cannot resurrect its prior session.
            committedSnapshot.current = null;
            setResult(null);
        }
        const refresh = async () => {
            if (refreshing || AppState.currentState === 'background') return;
            refreshing = true;
            const refreshStartMs = Date.now();
            const isManualReset = lastResetTokenRef.current !== fuelResetToken;
            if (isManualReset) {
                lastResetTokenRef.current = fuelResetToken;
                prevPricesBeforeResetRef.current = new Map(
                    (committedSnapshot.current?.stations || []).map(s => [s.id, s.price])
                );
            }
            let locationSource = resolvedFuelSearchContext?.locationSource || (manualLocationOverride ? 'manual' : 'cached');
            let msToLocationFix = 0;
            let msToCachedStations = null;
            try {
                let origin = Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } :
                    await getLastDeviceLocationRegion();
                if (cancelled) return;
                if (!origin) {
                    const permission = await Location.getForegroundPermissionsAsync();
                    if (permission.status !== 'granted' || cancelled) {
                        if (permission.status !== 'granted') locationSource = 'denied';
                        return;
                    }
                    const lastKnown = await Location.getLastKnownPositionAsync();
                    const fix = lastKnown || await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
                    locationSource = lastKnown ? 'lastKnown' : 'freshGps';
                    origin = fix.coords;
                }
                msToLocationFix = Math.max(0, Date.now() - refreshStartMs);
                if (cancelled) return;
                if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
                    setResolvedFuelSearchContext(buildResolvedFuelSearchContext({
                        origin, locationSource: 'device', fuelGrade: fuelType, radiusMiles,
                        preferredProvider, minimumRating, preferredBrands: preferences.preferredBrands, fuelMemberships: preferences.fuelMemberships, requiresE85,
                    }));
                }
                // Start MapKit tiles immediately, independently of price storage/network.
                setMapOrigin({ scope, latitude: origin.latitude, longitude: origin.longitude });
                const query = { latitude: origin.latitude, longitude: origin.longitude, fuelType, radiusMiles, preferredProvider, requiresE85: false };
                const e85Query = requiresE85 && fuelType !== 'e85' ? { ...query, fuelType: 'e85' } : null;
                const [cached, cachedE85] = await Promise.all([getCachedFuelPriceSnapshot(query), e85Query ? getCachedFuelPriceSnapshot(e85Query) : null]);
                if (cancelled) return;
                if (cached && (onboardingHandoff.getSnapshot() === 'idle' || cached.isFresh === true)) {
                    if (onboardingHandoff.getSnapshot() === 'preparing') await flushCachedEntry(cached.cacheKey);
                    if (cancelled) return;
                    msToCachedStations = Math.max(0, Date.now() - refreshStartMs);
                    publish(origin, cached, cachedE85 || getRetained()?.e85Snapshot);
                }
                const primaryRefresh = refreshFuelPriceSnapshot(query);
                const extraRefresh = e85Query ? refreshFuelPriceSnapshot(e85Query).catch(error => {
                    console.warn('[Home] E85 refresh failed:', error.message);
                    return { snapshot: cachedE85 || getRetained()?.e85Snapshot };
                }) : null;
                const fresh = await primaryRefresh;
                if (cancelled) return;
                if (onboardingHandoff.getSnapshot() === 'preparing') await flushCachedEntry(fresh.snapshot.cacheKey);
                if (cancelled) return;
                const freshStations = publish(origin, fresh.snapshot, cachedE85 || getRetained()?.e85Snapshot);
                const nowMs = Date.now();
                const msToFreshStations = Math.max(0, nowMs - refreshStartMs);
                lastLoadMsRef.current = msToFreshStations;
                const launchType = hasEmittedColdHomeLoad ? 'warm' : 'cold';
                if (!hasEmittedColdHomeLoad || isManualReset) {
                    hasEmittedColdHomeLoad = true;
                    void trackInstallationEvent('home_load_timing', {
                        launchType,
                        locationSource,
                        msToLocationFix,
                        ...(msToCachedStations !== null ? { msToCachedStations } : {}),
                        msToFreshStations,
                        msToMapReveal: Math.max(0, nowMs - (launchType === 'cold' ? PROCESS_LAUNCH_MS : refreshStartMs)),
                        stationCount: freshStations.length,
                        fuelGrade: fuelType,
                        radiusMiles,
                    });
                }
                if (isManualReset) {
                    const prevMap = prevPricesBeforeResetRef.current;
                    let pricesChangedCount = 0;
                    for (const s of freshStations) {
                        if (prevMap.has(s.id) && prevMap.get(s.id) !== s.price) pricesChangedCount += 1;
                    }
                    void trackInstallationEvent('refresh_outcome', {
                        succeeded: true,
                        durationMs: msToFreshStations,
                        stationCount: freshStations.length,
                        pricesChangedCount,
                    });
                }
                const covSig = `${scope}:${fresh.snapshot?.fetchedAt || ''}:${freshStations.length}`;
                if (covSig !== lastCoverageSignatureRef.current) {
                    lastCoverageSignatureRef.current = covSig;
                    void trackInstallationEvent('search_coverage_summary', buildSearchCoverageSummary({
                        snapshot: fresh.snapshot,
                        visibleStations: freshStations,
                        fuelGrade: fuelType,
                        radiusMiles,
                        fuelMemberships: preferences.fuelMemberships,
                        now: nowMs,
                    }));
                }
                const emptyReason = classifyEmptySearchReason({
                    snapshot: fresh.snapshot,
                    visibleStations: freshStations,
                    connected,
                    fuelGrade: fuelType,
                    requiresE85,
                    preferredBrands: preferences.preferredBrands,
                });
                if (emptyReason) {
                    const emptySig = `${scope}:${emptyReason}`;
                    if (emptySig !== lastEmptySignatureRef.current) {
                        lastEmptySignatureRef.current = emptySig;
                        void reviewPromptController.recordVeto('empty_search');
                        void trackInstallationEvent('search_empty_state', {
                            reason: emptyReason,
                            radiusMiles,
                            fuelGrade: fuelType,
                            requiresE85,
                            activeBrandFilterCount: Array.isArray(preferences.preferredBrands) ? preferences.preferredBrands.length : 0,
                        });
                    }
                }
                // E85 is additive: a slower secondary request cannot hold up
                // ordinary gasoline results or erase them on failure.
                if (extraRefresh) {
                    const extra = await extraRefresh;
                    if (cancelled) return;
                    if (onboardingHandoff.getSnapshot() === 'preparing' && extra?.snapshot?.cacheKey) {
                        await flushCachedEntry(extra.snapshot.cacheKey);
                    }
                    publish(origin, fresh.snapshot, extra?.snapshot);
                }
            } catch (error) {
                if (!cancelled) {
                    console.warn('[Home] Station load failed:', error.message);
                    void reviewPromptController.recordVeto('error');
                    void trackInstallationEvent('client_error', {
                        surface: 'home_stations',
                        stage: 'refresh',
                        errorCode: String(error?.code || error?.message || 'station_load_failed').slice(0, 80),
                        recoverable: true,
                    });
                    if (isManualReset) {
                        void trackInstallationEvent('refresh_outcome', {
                            succeeded: false,
                            durationMs: Math.max(0, Date.now() - refreshStartMs),
                            errorCode: String(error?.code || 'refresh_failed').slice(0, 80),
                        });
                    }
                    setResult(previous => previous?.continuityKey === continuityKey && previous.loaded ? previous : {
                        scope, continuityKey, origin: null, stations: [], loaded: false, error: error.message || 'Station load failed',
                    });
                }
            } finally { refreshing = false; }
        };
        refresh();
        const timer = setInterval(refresh, 5 * 60_000);
        const subscription = AppState.addEventListener('change', state => { if (state === 'active') refresh(); });
        return () => { cancelled = true; clearInterval(timer); clearTimeout(expiryTimer); subscription.remove(); };
    }, [recoveryGeneration, connected, active, scope, continuityKey, latitude, longitude, fuelType, radiusMiles, minimumRating, preferredProvider, requiresE85, setResolvedFuelSearchContext, preferences.preferredBrands, preferences.fuelMemberships, project]);

    return useMemo(() => {
        const origin = Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } :
            mapOrigin?.scope === scope ? { latitude: mapOrigin.latitude, longitude: mapOrigin.longitude } : null;
        if (result?.continuityKey !== continuityKey) return { origin, stations: [], loaded: false, loadMs: lastLoadMsRef.current };
        if (!active) return { ...result, origin: result.origin || origin, loadMs: lastLoadMsRef.current };
        // Rebase and re-filter synchronously, before an asynchronous cache read.
        // Stable station IDs keep native chips and the selected card mounted.
        return { ...result, origin, loadMs: lastLoadMsRef.current, stations: result.loaded && origin ? project(origin, result.snapshot, result.e85Snapshot) : [] };
    }, [result, mapOrigin, scope, continuityKey, latitude, longitude, active, project]);
}
