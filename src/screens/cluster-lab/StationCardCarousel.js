import { t } from '../../localization';
import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { Animated, FlatList, LayoutAnimation, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import GlassActionButton from '../../components/native/GlassActionButton';
import { requireNativeViewManager } from 'expo-modules-core';
import useStationDriveTime from './useStationDriveTime';
import StationPriceCard from './StationPriceCard';
import { pageFromOffset } from './stationCardModel';

const NativePages = requireNativeViewManager('FuelUpMapKitRouting', 'ClusterLabPageControl');

const StationCardCarousel = forwardRef(function StationCardCarousel({ stations, selectedId, origin, active, bottom, topInset = 0,
    fuelGrade, isDark, themeColors, onSelect, onNavigate, onGoTelemetry, onHeight, onShowAll, overview }, ref) {
    const { width, height, fontScale } = useWindowDimensions();
    const compact = height < 500;
    const list = useRef(null);
    const programmaticPage = useRef(null);
    const userScrolling = useRef(false);
    const measuredHeights = useRef(new Map());
    const [cardHeight, setCardHeight] = useState(230);
    const [hasMeasuredCard, setHasMeasuredCard] = useState(false);
    const [overlayLayoutHeight, setOverlayLayoutHeight] = useState(0);
    const [resetHeight, setResetHeight] = useState(0);
    const resetAnim = useRef(new Animated.Value(overview ? 0 : 1)).current;
    useEffect(() => {
        Animated.spring(resetAnim, {
            toValue: overview ? 0 : 1,
            damping: 22,
            stiffness: 320,
            mass: 0.85,
            useNativeDriver: true,
        }).start();
    }, [overview, resetAnim]);
    // Reserve space for map interaction and the page controls even when a
    // single station's intrinsic height exceeds the available screen.
    const scrollCards = compact || fontScale > 1.3;
    const availableHeight = height - topInset - bottom - resetHeight - 44;
    const visibleHeight = scrollCards
        ? Math.min(cardHeight, Math.max(96, availableHeight - Math.min(160, availableHeight * 0.3)))
        : cardHeight;
    const [now, setNow] = useState(Date.now);
    const index = Math.max(0, stations.findIndex(station => station.id === selectedId));
    const driveSeconds = useStationDriveTime(active ? origin : null, stations[index], now);
    const selected = useRef(index);
    selected.current = index;

    useEffect(() => {
        if (!active) return;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), 60000);
        return () => clearInterval(timer);
    }, [active]);

    useLayoutEffect(() => {
        measuredHeights.current.clear();
        setHasMeasuredCard(false);
        list.current?.scrollToOffset({ offset: selected.current * width, animated: false });
    }, [width, fontScale, compact]);

    useLayoutEffect(() => {
        // SwiftUI card sizing crosses the bridge after the initial RN layout.
        // Never fit the map against the provisional 230pt card or an old layout.
        if (hasMeasuredCard && resetHeight > 0 &&
            Math.abs(overlayLayoutHeight - (visibleHeight + resetHeight + 44)) <= 1) {
            onHeight(overlayLayoutHeight + bottom);
        }
    }, [hasMeasuredCard, overlayLayoutHeight, visibleHeight, resetHeight, bottom, onHeight]);

    useImperativeHandle(ref, () => ({
        scrollTo(index, animated = true) {
            userScrolling.current = false;
            programmaticPage.current = index;
            list.current?.scrollToOffset({ offset: index * width, animated });
        },
        syncSelection(index) {
            // A refreshed ranking may move the selected station. Correct only
            // when idle; a swipe owns its position until it settles.
            if (userScrolling.current || programmaticPage.current === index) return;
            programmaticPage.current = index;
            list.current?.scrollToOffset({ offset: index * width, animated: false });
        },
    }), [width]);

    const measureCard = useCallback((id, event) => {
        const measured = Math.ceil(event.nativeEvent.layout.height);
        if (!Number.isFinite(measured) || measured <= 0) return;
        setHasMeasuredCard(true);
        measuredHeights.current.set(id, measured);
        // Card content has no fixed height. Keep neighboring pages aligned.
        const tallest = Math.max(...measuredHeights.current.values());
        setCardHeight(value => {
            if (Math.abs(value - tallest) <= 1) return value;
            if (hasMeasuredCard) {
                LayoutAnimation.configureNext({
                    duration: 180,
                    update: { type: LayoutAnimation.Types.easeInEaseOut },
                });
            }
            return tallest;
        });
    }, [hasMeasuredCard]);

    const choose = page => {
        if (!stations[page]) return;
        programmaticPage.current = page;
        list.current?.scrollToOffset({ offset: page * width, animated: true });
        onSelect(stations[page].id);
    };
    const settle = offset => {
        const page = pageFromOffset(offset, width, stations.length);
        if (page === null) return;
        if (programmaticPage.current !== null) {
            if (page === programmaticPage.current) programmaticPage.current = null;
            return;
        }
        if (page !== selected.current) onSelect(stations[page].id);
    };

    return (
        <View pointerEvents="box-none" style={[styles.overlay, { bottom }]}
            onLayout={event => setOverlayLayoutHeight(event.nativeEvent.layout.height)}>
            <Animated.View pointerEvents={overview ? 'none' : 'box-none'} accessibilityElementsHidden={overview}
                onLayout={event => setResetHeight(event.nativeEvent.layout.height)}
                importantForAccessibility={overview ? 'no-hide-descendants' : 'auto'}
                style={[
                    styles.resetRow,
                    {
                        opacity: resetAnim,
                        transform: [
                            { translateY: resetAnim.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) },
                            { scale: resetAnim.interpolate({ inputRange: [0, 1], outputRange: [0.92, 1] }) },
                        ],
                    },
                ]}>
                <GlassActionButton title={t("Show all")} icon="arrow.up.left.and.arrow.down.right"
                    label={t("Show all stations")} hint={t("Fits all stations and your location on the map")}
                    isDark={isDark} onPress={onShowAll} />
            </Animated.View>
            <FlatList key={`${width}:${fontScale}`} ref={list} testID="glass-lab-station-cards" data={stations} horizontal pagingEnabled
                style={{ height: visibleHeight, flexGrow: 0 }} contentContainerStyle={styles.items}
                showsHorizontalScrollIndicator={false} keyExtractor={station => station.id}
                getItemLayout={(_, page) => ({ length: width, offset: page * width, index: page })}
                initialScrollIndex={index} initialNumToRender={3} maxToRenderPerBatch={3} windowSize={5}
                onScrollBeginDrag={() => { userScrolling.current = true; programmaticPage.current = null; }}
                onMomentumScrollEnd={event => {
                    userScrolling.current = false;
                    settle(event.nativeEvent.contentOffset.x);
                }}
                onScrollEndDrag={event => {
                    const offset = event.nativeEvent.targetContentOffset?.x;
                    if (Number.isFinite(offset)) {
                        // iOS supplies the eventual snap position before momentum.
                        userScrolling.current = Math.abs(offset - event.nativeEvent.contentOffset.x) > 1;
                        settle(offset);
                    } else {
                        userScrolling.current = false;
                    }
                }}
                renderItem={({ item, index: page }) => {
                    const card = <StationPriceCard station={item} rank={page + 1}
                        driveSeconds={page === index ? driveSeconds : null}
                        fuelGrade={item.dualPrices ? fuelGrade : item.fuelType || fuelGrade}
                        isDark={isDark} themeColors={themeColors} compact={compact} now={now}
                        onNavigate={onNavigate} onGoTelemetry={onGoTelemetry} onMeasure={measureCard} />;
                    return <View style={{ width, paddingHorizontal: 16 }}>
                        {scrollCards ? (
                            <ScrollView directionalLockEnabled nestedScrollEnabled contentInsetAdjustmentBehavior="never"
                                style={{ height: visibleHeight, borderRadius: 28, backgroundColor: themeColors.background }}>
                                {card}
                            </ScrollView>
                        ) : card}
                    </View>;
                }} />
            <NativePages style={styles.pages} pageCount={stations.length} currentPage={index} isDark={isDark}
                onPageChange={event => choose(event.nativeEvent.page)} />
        </View>
    );
});

export default StationCardCarousel;

const styles = StyleSheet.create({
    overlay: { position: 'absolute', left: 0, right: 0 },
    resetRow: { minHeight: 52, paddingBottom: 8, alignItems: 'center' },
    // Preserve the native button's measured height while hiding it. Removing it
    // changes the camera's usable viewport during the Show all flight.
    hiddenReset: { opacity: 0 },
    items: { alignItems: 'flex-start' },
    pages: { height: 44, marginHorizontal: 24 },
});
