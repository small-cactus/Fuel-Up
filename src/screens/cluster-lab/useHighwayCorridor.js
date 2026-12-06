import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchCorridorGasPrices } from '../../services/fuel/remote';
import { inspectHighwayStationAccessAsync } from '../../lib/FuelUpMapKitRouting';
import { buildLabStations } from './stationCardModel';
import { haversineMiles, scoreAndFilterCorridorStations } from '../../lib/highwayCorridor';

const INACTIVE_CORRIDOR = {
    active: false,
    roadName: '',
    direction: '',
    speedMph: 0,
    courseDegrees: 0,
    corridorLengthMiles: 0,
    confidence: 0,
    polyline: [],
};

const FETCH_BUFFER_MILES = 3.5;
const MIN_REFETCH_SHIFT_MILES = 1.5;

export default function useHighwayCorridor({
    active,
    origin,
    preferences,
    manualLocationOverride,
    nearbyStations,
}) {
    const [corridor, setCorridor] = useState(INACTIVE_CORRIDOR);
    const [userEnabled, setUserEnabled] = useState(true);
    const [rawCorridorQuotes, setRawCorridorQuotes] = useState(null);
    const [rawE85CorridorQuotes, setRawE85CorridorQuotes] = useState(null);
    const [accessById, setAccessById] = useState(() => ({}));

    const lastFetchAnchorRef = useRef(null);
    const lastFetchKeyRef = useRef('');
    const inFlightFetchKeyRef = useRef('');
    const fetchSeqRef = useRef(0);
    const accessSeqRef = useRef(0);
    const inspectedAccessKeysRef = useRef(new Set());
    const lastAccessSignatureRef = useRef('');

    const fuelType = preferences.preferredOctane;
    const userRadiusMiles = preferences.searchRadiusMiles;
    const minimumRating = preferences.minimumRating;
    const requiresE85 = Boolean(preferences.requiresE85);
    const preferredBrands = preferences.preferredBrands;
    const fuelMemberships = preferences.fuelMemberships;

    const highwayModeActive = Boolean(
        active &&
        !manualLocationOverride &&
        userEnabled &&
        corridor.active &&
        Array.isArray(corridor.polyline) &&
        corridor.polyline.length >= 2
    );

    const onHighwayCorridorChange = useCallback((event) => {
        const next = event?.nativeEvent || {};
        const isNowActive = Boolean(next.active && Array.isArray(next.polyline) && next.polyline.length >= 2);
        if (!isNowActive) {
            setCorridor(INACTIVE_CORRIDOR);
            setRawCorridorQuotes(null);
            setRawE85CorridorQuotes(null);
            setAccessById({});
            setUserEnabled(true);
            lastFetchAnchorRef.current = null;
            lastFetchKeyRef.current = '';
            inFlightFetchKeyRef.current = '';
            fetchSeqRef.current += 1;
            accessSeqRef.current += 1;
            inspectedAccessKeysRef.current.clear();
            lastAccessSignatureRef.current = '';
            return;
        }
        setCorridor({
            active: true,
            roadName: String(next.roadName || 'Highway'),
            direction: String(next.direction || ''),
            speedMph: Number(next.speedMph) || 0,
            courseDegrees: Number(next.courseDegrees) || 0,
            corridorLengthMiles: Number(next.corridorLengthMiles) || 0,
            confidence: Number(next.confidence) || 0,
            polyline: next.polyline,
        });
    }, []);

    const toggleHighwayMode = useCallback(() => {
        setUserEnabled((prev) => !prev);
    }, []);

    // Fetch curved-corridor station prices from Cloudflare edge whenever corridor locks on,
    // advances >= 1.5 miles along the highway, or fuel criteria change.
    // Uses a monotonic request sequence instead of effect-cleanup cancellation so routine
    // 0.5 mi polyline advances never discard an in-flight corridor response.
    useEffect(() => {
        if (!highwayModeActive) return;
        const head = corridor.polyline[0];
        const tail = corridor.polyline[corridor.polyline.length - 1];
        if (!Array.isArray(head) || !Array.isArray(tail)) return;

        const criteriaKey = `${fuelType}:${requiresE85 ? 1 : 0}`;
        const prevAnchor = lastFetchAnchorRef.current;
        const shiftedMiles = prevAnchor ? haversineMiles(prevAnchor.head, head) : Infinity;
        const tailChanged = prevAnchor ? haversineMiles(prevAnchor.tail, tail) >= 2.0 : true;

        if (criteriaKey === lastFetchKeyRef.current && shiftedMiles < MIN_REFETCH_SHIFT_MILES && !tailChanged) {
            return;
        }
        const reqKey = `${criteriaKey}:${head[0].toFixed(2)},${head[1].toFixed(2)}`;
        if (inFlightFetchKeyRef.current === reqKey) return;

        inFlightFetchKeyRef.current = reqKey;
        const seq = ++fetchSeqRef.current;

        // Compact to <= 20 evenly spaced points for ultra-fast Worker edge execution.
        const rawPts = corridor.polyline;
        const compactPts = rawPts.length <= 20 ? rawPts : Array.from({ length: 20 }, (_, i) =>
            rawPts[Math.min(rawPts.length - 1, Math.round((i * (rawPts.length - 1)) / 19))]
        );

        (async () => {
            try {
                const primary = await fetchCorridorGasPrices({
                    points: compactPts,
                    bufferMiles: FETCH_BUFFER_MILES,
                    fuelType,
                    requiresE85: false,
                });
                if (fetchSeqRef.current !== seq) return;
                if (Array.isArray(primary?.quotes) && primary.quotes.length > 0) {
                    setRawCorridorQuotes(primary.quotes);
                    lastFetchAnchorRef.current = { head, tail };
                    lastFetchKeyRef.current = criteriaKey;
                }

                if (requiresE85 && fuelType !== 'e85') {
                    const extra = await fetchCorridorGasPrices({
                        points: compactPts,
                        bufferMiles: FETCH_BUFFER_MILES,
                        fuelType: 'e85',
                        requiresE85: false,
                    });
                    if (fetchSeqRef.current === seq && Array.isArray(extra?.quotes)) {
                        setRawE85CorridorQuotes(extra.quotes);
                    }
                } else if (fetchSeqRef.current === seq) {
                    setRawE85CorridorQuotes(null);
                }
            } finally {
                if (inFlightFetchKeyRef.current === reqKey) {
                    inFlightFetchKeyRef.current = '';
                }
            }
        })();
    }, [highwayModeActive, corridor.polyline, fuelType, requiresE85]);

    // Build filtered corridor station list (preserving memberships, brand preferences, min rating, E85 dual prices).
    const baseCorridorStations = useMemo(() => {
        if (!highwayModeActive) return [];
        const corridorOrigin = corridor.polyline[0]
            ? { latitude: corridor.polyline[0][0], longitude: corridor.polyline[0][1] }
            : origin;
        if (!corridorOrigin) return [];

        const wideRadius = Math.max(32, (corridor.corridorLengthMiles || 22) + FETCH_BUFFER_MILES + 2);
        const sourceQuotes = Array.isArray(rawCorridorQuotes) && rawCorridorQuotes.length > 0
            ? rawCorridorQuotes
            : null;

        const labStations = sourceQuotes
            ? buildLabStations(
                { topStations: sourceQuotes },
                {
                    origin: corridorOrigin,
                    radiusMiles: wideRadius,
                    minimumRating,
                    fuelGrade: fuelType,
                    requiresE85,
                    preferredBrands,
                    fuelMemberships,
                },
                Array.isArray(rawE85CorridorQuotes) ? { topStations: rawE85CorridorQuotes } : null
            )
            : (nearbyStations || []);

        return scoreAndFilterCorridorStations(labStations, corridor, accessById, {
            preferredBrands,
            userRadiusMiles,
        });
    }, [
        highwayModeActive,
        corridor,
        origin,
        rawCorridorQuotes,
        rawE85CorridorQuotes,
        nearbyStations,
        minimumRating,
        fuelType,
        userRadiusMiles,
        requiresE85,
        preferredBrands,
        fuelMemberships,
        accessById,
    ]);

    // Inspect top 4 corridor stations via native MKDirections to extract exact highway exits,
    // detour minutes, and U-turn / missed-exit reachability checks.
    // Uses a monotonic sequence rather than effect-cleanup cancellation so routine polyline
    // updates while driving never discard in-flight exit lookup results.
    useEffect(() => {
        if (!highwayModeActive || baseCorridorStations.length === 0) return;
        const head = corridor.polyline[0];
        if (!Array.isArray(head)) return;

        const anchorBucket = `${head[0].toFixed(2)},${head[1].toFixed(2)}`;
        const topCandidates = baseCorridorStations
            .slice(0, 4)
            .filter((s) => !inspectedAccessKeysRef.current.has(`${anchorBucket}:${s.id}`));
        if (topCandidates.length === 0) return;

        const sig = `${anchorBucket}:${topCandidates.map((s) => s.id).join(',')}`;
        if (sig === lastAccessSignatureRef.current) return;
        lastAccessSignatureRef.current = sig;
        for (const s of topCandidates) {
            inspectedAccessKeysRef.current.add(`${anchorBucket}:${s.id}`);
        }
        const seq = ++accessSeqRef.current;

        (async () => {
            try {
                const results = await inspectHighwayStationAccessAsync({
                    origin: { latitude: head[0], longitude: head[1] },
                    speedMph: corridor.speedMph || 60,
                    stations: topCandidates.map((s) => ({
                        id: s.id,
                        latitude: s.latitude,
                        longitude: s.longitude,
                        alongMiles: s.corridorAheadMiles ?? 0,
                        offRouteMiles: s.corridorOffRouteMiles ?? 0,
                    })),
                });
                if (accessSeqRef.current !== seq || !Array.isArray(results) || results.length === 0) return;
                setAccessById((prev) => {
                    const next = { ...prev };
                    for (const item of results) {
                        if (item?.id) next[String(item.id)] = item;
                    }
                    return next;
                });
            } catch {
                // Non-fatal: geometric projection & reachability remain active.
            }
        })();
    }, [highwayModeActive, corridor.polyline, corridor.speedMph, baseCorridorStations]);

    const effectiveHorizonMiles = highwayModeActive
        ? (baseCorridorStations[0]?.corridorHorizonMiles ?? Math.min(12, corridor.corridorLengthMiles || 10))
        : 0;

    return {
        corridor,
        highwayModeEnabled: userEnabled,
        highwayModeActive,
        effectiveHorizonMiles,
        showHighwayPill: Boolean(active && !manualLocationOverride && corridor.active),
        corridorStations: highwayModeActive && baseCorridorStations.length > 0 ? baseCorridorStations : null,
        onHighwayCorridorChange,
        toggleHighwayMode,
    };
}
