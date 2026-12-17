import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { requireNativeViewManager } from 'expo-modules-core';
import { useLocalSearchParams } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { useTheme } from '../../ThemeContext';
import { usePreferences } from '../../PreferencesContext';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { openStationNavigation } from '../../lib/openNavigation';
import { recordResearchInteraction } from '../../lib/researchInteractions';
import { trackInstallationEvent } from '../../lib/installationTelemetry';
import { reviewPromptController } from '../../lib/reviewPromptEngine';
import useReviewPrompt from '../../hooks/useReviewPrompt';
import {
    buildLineupSnapshot,
    buildStationChoiceMetrics,
    classifyMotionAndHeading,
    firstSessionTracker,
    recordGoAndCheckBounce,
} from '../../lib/productTelemetry';
import { onboardingHandoff } from '../../lib/onboardingHandoff';
import { finishLaunch } from '../../lib/launchReadiness';
import { useLaunchReady } from '../../components/LaunchSplash';
import useClusterLabStations from './useClusterLabStations';
import useHighwayCorridor from './useHighwayCorridor';
import { useAppState } from '../../AppStateContext';
import usePriceWatch from './usePriceWatch';
import useHomeDeviceLocation from './useHomeDeviceLocation';
import StationCardCarousel from './StationCardCarousel';
import FuelUpHeaderLogo from '../../components/FuelUpHeaderLogo';
import HighwayCorridorPill from '../../components/native/HighwayCorridorPill';
import TopCanopy from '../../components/TopCanopy';
import useNetworkStatus from '../../lib/useNetworkStatus';
import { nativeMapProbeToken } from './mapProbeRoute.cjs';

const NativeMap = Platform.OS === 'ios' ? requireNativeViewManager('FuelUpMapKitRouting') : null;
const EMPTY_ORIGIN = {};

export default function HomeScreen() {
    const active = useIsFocused();
    const network = useNetworkStatus();
    const unavailable = network.connected === false || network.services.some(service => service.status === 'unresponsive');
    useEffect(() => { if (unavailable) finishLaunch(); }, [unavailable]);
    const revealed = useLaunchReady();
    useHomeDeviceLocation(active);
    const { isDark, themeColors } = useTheme();
    const { preferences, isLoading: preferencesLoading } = usePreferences();
    const insets = useSafeAreaInsets();
    const headerStyle = useMemo(() => [styles.header, { paddingTop: insets.top }], [insets.top]);
    const { origin, stations: nearbyStations, loaded, error, loadMs } = useClusterLabStations(active);
    const { manualLocationOverride } = useAppState();
    const highway = useHighwayCorridor({
        active,
        origin,
        preferences,
        manualLocationOverride,
        nearbyStations,
    });
    const stations = highway.corridorStations ?? nearbyStations;
    usePriceWatch({active, preferencesReady: !preferencesLoading, manual: Boolean(manualLocationOverride), preferences, stations: nearbyStations, origin, loaded, error});
    useEffect(() => { if (error) onboardingHandoff.fail(new Error('Could not load nearby prices. Check your connection and try Save again.')); }, [error]);
    const mapReady = useCallback(() => { finishLaunch(); onboardingHandoff.mapReady(); }, []);
    const probeParams = useLocalSearchParams();
    const map = useRef(null);
    const carousel = useRef(null);
    const [selectedId, setSelectedId] = useState(null);
    const [overview, setOverview] = useState(true);
    const [overlayHeight, setOverlayHeight] = useState(0);
    const stationsLoadedAtRef = useRef(0);
    const viewedStationIdsRef = useRef(new Set());
    const maxRankViewedRef = useRef(1);
    const lastSelectionPathRef = useRef('direct_rank1');
    const pendingShowAllRef = useRef(null);
    const lastGestureAtRef = useRef(0);
    useReviewPrompt({
        active,
        revealed,
        loaded,
        error,
        unavailable,
        stations,
        preferences,
        highwayActive: Boolean(highway.corridor.active),
        highwayStationCount: highway.corridorStations?.length || 0,
        speedMph: highway.corridor.speedMph || 0,
        loadMs,
        lastGestureAtRef,
    });
    const selection = !overview && stations.some(station => station.id === selectedId) ? selectedId : stations[0]?.id;
    const selectedIndex = stations.findIndex(station => station.id === selection);
    useEffect(() => {
        if (loaded && stations.length > 0) {
            if (!stationsLoadedAtRef.current) stationsLoadedAtRef.current = Date.now();
            firstSessionTracker.markStationsLoaded();
            if (stations[0]?.id) viewedStationIdsRef.current.add(stations[0].id);
        }
    }, [loaded, stations]);
    useEffect(() => {
        if (active) {
            setOverview(true);
            setSelectedId(null);
            carousel.current?.scrollTo(0, false);
        }
    }, [active]);
    useEffect(() => {
        if (selectedId !== selection) {
            setSelectedId(selection || null);
        }
    }, [selectedId, selection]);
    useEffect(() => {
        if (selectedIndex >= 0) carousel.current?.syncSelection(selectedIndex);
    }, [selectedIndex]);
    const select = useCallback(id => {
        const index = stations.findIndex(s => s.id === id);
        const station = index >= 0 ? stations[index] : null;
        const rank = index >= 0 ? index + 1 : undefined;
        if (station) {
            lastGestureAtRef.current = Date.now();
            viewedStationIdsRef.current.add(station.id);
            if (rank && rank > maxRankViewedRef.current) maxRankViewedRef.current = rank;
            lastSelectionPathRef.current = 'carousel_swipe';
            firstSessionTracker.markSelect();
            const metrics = buildStationChoiceMetrics({
                station, stations, rank, fuelGrade: preferences.preferredOctane,
                preferredBrands: preferences.preferredBrands, fuelMemberships: preferences.fuelMemberships,
            });
            void recordResearchInteraction('station_select', {
                station, rank, fuelGrade: preferences.preferredOctane, surface: 'station_carousel', ...metrics,
            });
        }
        setOverview(false);
        setSelectedId(id);
        void map.current?.focusStation(id);
    }, [stations, preferences.preferredOctane, preferences.preferredBrands, preferences.fuelMemberships]);
    const showAll = useCallback(() => {
        const fromRank = selectedIndex >= 0 ? selectedIndex + 1 : undefined;
        pendingShowAllRef.current = { fromRank, at: Date.now() };
        setOverview(true);
        setSelectedId(stations[0]?.id || null);
        carousel.current?.scrollTo(0, false);
        void map.current?.showAll();
        // Fallback if native onOverviewChange doesn't emit show_all metrics (e.g. non-iOS).
        setTimeout(() => {
            if (pendingShowAllRef.current) {
                const pending = pendingShowAllRef.current;
                pendingShowAllRef.current = null;
                void recordResearchInteraction('map_show_all', { surface: 'home_map', fromRank: pending.fromRank });
            }
        }, 250);
    }, [stations, selectedIndex]);
    const overviewChanged = useCallback(event => {
        const payload = event.nativeEvent || {};
        setOverview(Boolean(payload.overview));
        if (payload.reason === 'show_all' && pendingShowAllRef.current) {
            const pending = pendingShowAllRef.current;
            pendingShowAllRef.current = null;
            void recordResearchInteraction('map_show_all', {
                surface: 'home_map',
                fromRank: pending.fromRank,
                fromAltitudeMeters: payload.fromAltitudeMeters,
                toAltitudeMeters: payload.toAltitudeMeters,
                msInFocusedView: payload.msInFocusedView,
            });
        }
    }, []);
    const mapSelected = useCallback(event => {
        const native = event.nativeEvent || {};
        const id = native.id;
        const index = stations.findIndex(station => station.id === id);
        if (index < 0) return;
        const station = stations[index];
        const rank = index + 1;
        lastGestureAtRef.current = Date.now();
        viewedStationIdsRef.current.add(station.id);
        if (rank > maxRankViewedRef.current) maxRankViewedRef.current = rank;
        lastSelectionPathRef.current = 'map_pin';
        firstSessionTracker.markSelect();
        const metrics = buildStationChoiceMetrics({
            station, stations, rank, fuelGrade: preferences.preferredOctane,
            preferredBrands: preferences.preferredBrands, fuelMemberships: preferences.fuelMemberships,
        });
        void recordResearchInteraction('station_select', {
            station, rank, fuelGrade: preferences.preferredOctane, surface: 'map_pin',
            wasCluster: native.wasCluster,
            clusterSize: native.clusterSize,
            didFocusZoom: native.didFocusZoom,
            usedHardZoomFloor: native.usedHardZoomFloor,
            focusedAltitudeMeters: native.focusedAltitudeMeters,
            ...metrics,
        });
        setOverview(false);
        setSelectedId(id);
        carousel.current?.scrollTo(index);
    }, [stations, preferences.preferredOctane, preferences.preferredBrands, preferences.fuelMemberships]);
    const openedAlert = useRef(null);
    const openedWidgetTap = useRef(null);
    useEffect(() => {
        const { widgetStationId, widgetTapToken } = probeParams;
        if (!active || !loaded || !revealed || !widgetTapToken || widgetTapToken === openedWidgetTap.current) return;
        openedWidgetTap.current = widgetTapToken;
        const targetId = widgetStationId ? String(widgetStationId) : '';
        const index = targetId ? stations.findIndex(station => station.id === targetId) : -1;
        const foundStation = index >= 0 ? stations[index] : null;
        void trackInstallationEvent('widget_opened', {
            stationId: targetId.slice(0, 120),
            stationStillAvailable: Boolean(foundStation),
            ...(foundStation ? { displayedRank: index + 1, fuelGrade: preferences.preferredOctane } : {}),
        });
        if (index < 0) return;
        lastSelectionPathRef.current = 'widget';
        setOverview(false);
        setSelectedId(targetId);
        carousel.current?.scrollTo(index);
        void map.current?.focusStation(targetId);
    }, [active, loaded, revealed, probeParams.widgetStationId, probeParams.widgetTapToken, stations, preferences.preferredOctane]);
    useEffect(() => {
        const { priceDropStation, priceDropId } = probeParams;
        if (!active || !loaded || !revealed || !priceDropId || priceDropId === openedAlert.current) return;
        openedAlert.current = priceDropId;
        const index = stations.findIndex(station => station.id === priceDropStation);
        const foundStation = index >= 0 ? stations[index] : null;
        void trackInstallationEvent('price_alert_opened', {
            priceDropId: String(priceDropId).slice(0, 120),
            stationId: priceDropStation ? String(priceDropStation).slice(0, 120) : '',
            stationStillAvailable: Boolean(foundStation),
            ...(foundStation ? {
                displayedRank: index + 1,
                price: Number.isFinite(foundStation.price) ? Math.round(foundStation.price * 100) / 100 : undefined,
                fuelGrade: preferences.preferredOctane,
            } : {}),
        });
        void reviewPromptController.recordPriceAlertOpened({
            stationStillAvailable: Boolean(foundStation),
            displayedRank: index + 1,
        });
        if (index < 0) return;
        lastSelectionPathRef.current = 'price_alert';
        setOverview(false);
        setSelectedId(priceDropStation);
        carousel.current?.scrollTo(index);
        void map.current?.focusStation(priceDropStation);
    }, [active, loaded, revealed, probeParams.priceDropStation, probeParams.priceDropId, stations, preferences.preferredOctane]);

    const goTelemetry = useCallback((station, rank, fuelGrade, currentPrice) => {
        const now = Date.now();
        firstSessionTracker.markGo();
        const enrichedStation = { ...station, price: currentPrice };
        const metrics = buildStationChoiceMetrics({
            station: enrichedStation, stations, rank, fuelGrade,
            preferredBrands: preferences.preferredBrands, fuelMemberships: preferences.fuelMemberships, now,
        });
        const motion = classifyMotionAndHeading({ origin, station });
        const msFromLoaded = stationsLoadedAtRef.current > 0 ? Math.max(0, now - stationsLoadedAtRef.current) : undefined;
        const bounce = recordGoAndCheckBounce({ stationId: station?.id, rank, now });
        if (bounce) {
            void trackInstallationEvent('go_return_bounce', bounce);
            void reviewPromptController.recordGoBounce({ now });
        } else {
            void reviewPromptController.recordStationGo({ rank, now });
        }
        const lineup = buildLineupSnapshot({
            stations, chosenStationId: station?.id, fuelGrade,
            preferredBrands: preferences.preferredBrands, now,
        });
        if (lineup.length > 0) {
            void trackInstallationEvent('lineup_snapshot', {
                stationId: station?.id ? String(station.id) : '',
                fuelGrade,
                displayedRank: rank,
                totalCandidates: stations.length,
                radiusMiles: preferences.searchRadiusMiles,
                lineup,
            });
        }
        return {
            ...metrics,
            ...motion,
            msFromStationsLoadedToGo: msFromLoaded,
            uniqueStationsViewed: viewedStationIdsRef.current.size,
            maxRankViewed: maxRankViewedRef.current,
            selectionPath: lastSelectionPathRef.current,
        };
    }, [stations, origin, preferences.preferredBrands, preferences.fuelMemberships, preferences.searchRadiusMiles]);

    const handleMapInteraction = useCallback(event => {
        lastGestureAtRef.current = Date.now();
        const native = event.nativeEvent || {};
        const distMi = Number(native.viewportCenterDistanceFromUserMiles);
        const radiusMi = Number(preferences.searchRadiusMiles);
        const exceededSearchRadius = Number.isFinite(distMi) && Number.isFinite(radiusMi) && radiusMi > 0
            ? distMi > radiusMi
            : undefined;
        void recordResearchInteraction('map_gesture', {
            ...native,
            ...(exceededSearchRadius !== undefined ? { exceededSearchRadius } : {}),
        });
    }, [preferences.searchRadiusMiles]);

    const navigate = useCallback(station => {
        void openStationNavigation({ latitude: station.latitude, longitude: station.longitude,
            label: station.name, navigationApp: preferences.navigationApp });
    }, [preferences.navigationApp]);
    if (!NativeMap) return <View style={styles.map} />;
    return (
        <View style={styles.map}>
        <NativeMap ref={map}
            style={StyleSheet.absoluteFill}
            origin={origin || EMPTY_ORIGIN}
            stations={stations}
            isDark={isDark}
            mapStyle={preferences.mapStyle}
            active={active}
            highwayModeEnabled={highway.highwayModeEnabled && !manualLocationOverride}
            highwayDisplayMiles={highway.effectiveHorizonMiles}
            overlayBottomInset={stations.length ? overlayHeight + 8 : 0}
            contentReady={loaded && (!stations.length || overlayHeight > 0)}
            revealed={revealed}
            onMapReady={mapReady}
            onStationSelect={mapSelected}
            onResearchMapInteraction={handleMapInteraction}
            onOverviewChange={overviewChanged}
            onHighwayCorridorChange={highway.onHighwayCorridorChange}
            probeToken={nativeMapProbeToken(probeParams, __DEV__)}
        />
        {stations.length > 0 && <StationCardCarousel ref={carousel} stations={stations} selectedId={selection} origin={origin}
            active={active} topInset={insets.top} bottom={insets.bottom + 12} fuelGrade={preferences.preferredOctane}
            isDark={isDark} themeColors={themeColors} onSelect={select} onNavigate={navigate}
            onGoTelemetry={goTelemetry}
            onHeight={setOverlayHeight} onShowAll={showAll} overview={overview} />}
        <TopCanopy height={insets.top + (highway.showHighwayPill ? 84 : 44)} />
        <View pointerEvents="box-none" style={headerStyle}>
            <View pointerEvents="none">
                <FuelUpHeaderLogo isDark={isDark || preferences.mapStyle === 'satellite'} />
            </View>
            {highway.showHighwayPill && (
                <HighwayCorridorPill
                    roadName={highway.corridor.roadName}
                    stationCount={stations.length}
                    enabled={highway.highwayModeEnabled}
                    isDark={isDark}
                    onToggle={highway.toggleHighwayMode}
                />
            )}
        </View>
        </View>
    );
}

const styles = StyleSheet.create({
    map: { flex: 1 },
    header: {
        position: 'absolute', top: 0, left: 0, right: 0,
        alignItems: 'center', paddingBottom: 10, zIndex: 10,
    },
});
