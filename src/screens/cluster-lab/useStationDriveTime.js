import { useEffect, useRef, useState } from 'react';
import { getDrivingTimeAsync } from '../../lib/FuelUpMapKitRouting';

// Ask Maps only for the settled card. Reuse ETAs for nearby GPS fixes and
// briefly cache failures so a swipe back does not immediately retry.
export default function useStationDriveTime(origin, station, now) {
    const cache = useRef(new Map());
    const [result, setResult] = useState(null);
    const latitude = station?.latitude;
    const longitude = station?.longitude;
    const originFix = useRef(origin);
    originFix.current = origin;
    const hasCoordinates = [origin?.latitude, origin?.longitude, latitude, longitude].every(Number.isFinite);
    const key = hasCoordinates && !Number.isFinite(station?.expectedTravelTimeSeconds)
        ? [origin.latitude.toFixed(3), origin.longitude.toFixed(3), latitude, longitude].join(',')
        : null;

    useEffect(() => {
        if (!key) return;
        const saved = cache.current.get(key);
        if (saved && saved.expires > Date.now()) {
            setResult(saved);
            return;
        }
        let active = true;
        const timer = setTimeout(async () => {
            const { latitude: lat, longitude: lon } = originFix.current || {};
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
            let seconds = null;
            try {
                const eta = await getDrivingTimeAsync({ latitude: lat, longitude: lon }, { latitude, longitude });
                if (Number.isFinite(eta) && eta >= 0) seconds = eta;
            } catch {
                // The card keeps its labeled distance-based estimate when Maps is unavailable.
            }
            if (!active) return;
            const next = { key, seconds, expires: Date.now() + (seconds === null ? 60000 : 300000) };
            cache.current.delete(key);
            cache.current.set(key, next);
            if (cache.current.size > 32) cache.current.delete(cache.current.keys().next().value);
            setResult(next);
        }, 350);
        return () => { active = false; clearTimeout(timer); };
    }, [key, latitude, longitude, now]);

    return result?.key === key ? result?.seconds : null;
}
