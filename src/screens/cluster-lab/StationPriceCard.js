import React, { memo, useCallback, useRef } from 'react';
import { driveTimeText, relativeTime } from '../../localization';
import NativeStationCard from '../../components/native/NativeStationCard';
import { createStationCardPresentation, reuseStationCardPresentation } from '../../lib/stationCardPresentation';

const { stationWordmark } = require('../../lib/stationWordmark.cjs');

const Card = memo(NativeStationCard);

export default function StationPriceCard({ station, now, onMeasure, driveSeconds, ...props }) {
    const latestStation = useRef(station);
    latestStation.current = station;
    const getStation = useCallback(() => latestStation.current, []);
    const onLayout = useCallback(event => onMeasure(station.id, event), [station.id, onMeasure]);
    const presentation = useRef(null);
    presentation.current = reuseStationCardPresentation(presentation.current,
        createStationCardPresentation(station, props.fuelGrade, now, { driveTimeText, relativeTime }, driveSeconds));
    return <Card {...props} wordmark={stationWordmark(station)} presentation={presentation.current} getStation={getStation} onLayout={onLayout} />;
}
