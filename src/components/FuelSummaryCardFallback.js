import React, { memo, useCallback } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { GlassContainer, GlassView } from 'expo-glass-effect';
import { SymbolView } from 'expo-symbols';

import { driveTimeText } from '../localization';
import PredictedPriceFlag from './PredictedPriceFlag';
import {
    getFuelGradeMeta,
    normalizeFuelGrade,
    resolveQuotePriceForFuelGrade,
} from '../lib/fuelGrade';

const outlineOffsets = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
const GO_BUTTON_GREEN = '#34C759';
const CARD_GLASS_EFFECT_STYLE = {
    style: 'clear',
    animate: true,
    animationDuration: 0.2,
};

function formatPrice(price) {
    if (typeof price !== 'number' || Number.isNaN(price)) {
        return '--';
    }

    return price.toFixed(2);
}

function formatRelativeTime(updatedAt) {
    if (!updatedAt) return 'Unknown';
    const updated = new Date(updatedAt).getTime();
    const now = Date.now();
    const diffMins = Math.floor((now - updated) / 60000);

    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours}h ago`;
    const diffDays = Math.floor(diffHours / 24);
    return `${diffDays}d ago`;
}

function truncateStationTitle(title, { hasRating }) {
    if (typeof title !== 'string') {
        return title;
    }

    // Slightly looser limits than the old maximalist layout because the
    // header row no longer has to budget space for the prominent
    // "ESTIMATED" pill — it's now an inline "info" glyph.
    const maxLength = hasRating ? 22 : 30;

    if (title.length <= maxLength) {
        return title;
    }

    return `${title.slice(0, maxLength - 1).trimEnd()}…`;
}

function FuelSummaryCard({
    isDark,
    isRefreshing,
    errorMsg,
    quote,
    themeColors,
    rank,
    glassTintColor,
    fuelGrade = 'regular',
    onNavigatePress,
}) {
    const { fontScale } = useWindowDimensions();
    const stacked = fontScale > 1.3;
    const selectedFuelGrade = normalizeFuelGrade(fuelGrade);
    const selectedGradeMeta = getFuelGradeMeta(selectedFuelGrade);
    const selectedGradePrice = resolveQuotePriceForFuelGrade(quote, selectedFuelGrade);

    const priceLabel = `$${formatPrice(selectedGradePrice)}`;
    const hasFailureState = !quote && Boolean(errorMsg);
    const title = hasFailureState ? 'No Prices Returned' : quote?.stationName || 'Cheapest Nearby';
    const showRating = quote?.rating != null;
    const displayTitle = stacked ? title : truncateStationTitle(title, { hasRating: showRating });
    const subtitle = quote ? driveTimeText(quote.distanceMiles, quote.expectedTravelTimeSeconds) : null;
    const canNavigate = Boolean(
        !hasFailureState &&
        typeof onNavigatePress === 'function' &&
        typeof quote?.latitude === 'number' && Math.abs(quote.latitude) <= 90 &&
        typeof quote?.longitude === 'number' && Math.abs(quote.longitude) <= 180
    );

    const handleNavigatePress = useCallback(() => {
        if (typeof onNavigatePress === 'function' && quote) {
            onNavigatePress(quote);
        }
    }, [onNavigatePress, quote]);

    return (
        <GlassContainer spacing={0} style={styles.cardGroup}>
            <GlassView
                style={styles.card}
                tintColor={glassTintColor ?? (isDark ? '#101010ff' : '#FFFFFF')}
                glassEffectStyle={CARD_GLASS_EFFECT_STYLE}
            >
                <View style={styles.contentBlock}>
                    {/* Put Go in reading order when enlarged text needs the full width. */}
                    <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={canNavigate ? `Navigate to ${quote?.stationName || 'station'}` : 'Navigate (unavailable)'}
                        accessibilityState={{ disabled: !canNavigate }}
                        onPress={handleNavigatePress}
                        disabled={!canNavigate}
                        hitSlop={8}
                        style={({ pressed }) => [
                            stacked ? styles.inlineGo : styles.goPressable,
                            {
                                opacity: !canNavigate ? 0.45 : (pressed ? 0.78 : 1),
                            },
                        ]}
                    >
                        <View style={styles.goButton}>
                            <Text style={styles.goButtonText} numberOfLines={1}>Go</Text>
                        </View>
                    </Pressable>

                    <View style={[styles.headerRow, stacked && { paddingRight: 0 }]}>
                        <View style={styles.headerContent}>
                            <View style={[styles.titleRow, stacked && styles.vertical]}>
                                {rank ? (
                                    <View style={[styles.rankBadge, { backgroundColor: themeColors.text }]}>
                                        <Text style={[styles.rankText, { color: themeColors.background }]}>#{rank}</Text>
                                    </View>
                                ) : null}
                                <Text
                                    style={[styles.cardTitle, { color: themeColors.text }]}
                                    numberOfLines={stacked ? undefined : 1}
                                    adjustsFontSizeToFit
                                    minimumFontScale={0.85}
                                    allowFontScaling
                                >
                                    {displayTitle}
                                </Text>
                                {showRating ? (
                                    <View style={styles.ratingRow}>
                                        <SymbolView name="star.fill" size={12} tintColor="#FFB800" />
                                        <Text
                                            style={[styles.ratingText, { color: themeColors.text }]}
                                            numberOfLines={1}
                                            adjustsFontSizeToFit
                                            minimumFontScale={0.85}
                                            allowFontScaling
                                        >
                                            {quote.rating.toFixed(1)}
                                        </Text>
                                    </View>
                                ) : null}
                            </View>
                        </View>
                        {isRefreshing ? <ActivityIndicator size="small" color={themeColors.text} /> : null}
                    </View>

                    <View style={[styles.priceBlock, stacked && { paddingRight: 0 }]}>
                        <View style={[styles.gradeLabelRow, stacked && { flexWrap: 'wrap' }]}>
                            <Text
                                style={[styles.gradeLabelText, { color: themeColors.text }]}
                                numberOfLines={1}
                                adjustsFontSizeToFit
                                minimumFontScale={0.85}
                                allowFontScaling
                            >
                                {selectedGradeMeta.label}
                            </Text>
                            <Text
                                style={[styles.gradeOctaneText, { color: themeColors.text }]}
                                numberOfLines={1}
                                adjustsFontSizeToFit
                                minimumFontScale={0.85}
                                allowFontScaling
                            >
                                {selectedGradeMeta.octane === selectedGradeMeta.label ? '' : selectedGradeMeta.octane}
                            </Text>
                            <PredictedPriceFlag
                                validation={quote?.validation}
                                isDark={isDark}
                                themeColors={themeColors}
                            />
                        </View>
                        <View style={[styles.priceRow, stacked && styles.vertical]}>
                            <View style={styles.priceSticker}>
                                {outlineOffsets.map(([x, y]) => (
                                    <Text key={`${x},${y}`} accessible={false} accessibilityElementsHidden
                                        importantForAccessibility="no-hide-descendants" numberOfLines={1}
                                        adjustsFontSizeToFit minimumFontScale={0.7} allowFontScaling
                                        style={[styles.cardPrice, styles.outline, { transform: [{ translateX: x }, { translateY: y }] }]}>
                                        {priceLabel}
                                    </Text>
                                ))}
                                <Text style={styles.cardPrice} numberOfLines={1} adjustsFontSizeToFit
                                    minimumFontScale={0.7} allowFontScaling>{priceLabel}</Text>
                            </View>
                            <Text style={[styles.perGallon, { color: themeColors.text }]}>/ gal</Text>
                        </View>
                    </View>

                    <View style={styles.footerRow}>
                        <View style={[styles.metaBlock, stacked && { flexWrap: 'wrap' }]}>
                            <Text
                                style={[styles.cardMeta, { color: themeColors.text }]}
                                numberOfLines={1}
                                adjustsFontSizeToFit
                                minimumFontScale={0.85}
                                allowFontScaling
                            >
                                {subtitle || (hasFailureState ? 'No prices returned' : 'Loading your location')}
                            </Text>

                            {quote?.updatedAt && (
                                <>
                                    <Text
                                        style={[styles.metaSeparator, { color: themeColors.text }]}
                                        allowFontScaling
                                    >
                                        ·
                                    </Text>
                                    <SymbolView
                                        name="clock.fill"
                                        size={10}
                                        tintColor={themeColors.text}
                                        style={styles.metaClockIcon}
                                    />
                                    <Text
                                        style={[styles.cardMeta, { color: themeColors.text }]}
                                        numberOfLines={1}
                                        adjustsFontSizeToFit
                                        minimumFontScale={0.85}
                                        allowFontScaling
                                    >
                                        {formatRelativeTime(quote.updatedAt)}
                                    </Text>
                                </>
                            )}
                        </View>
                    </View>

                    {errorMsg ? (
                        <Text style={[styles.cardNotice, { color: themeColors.text }]}>{errorMsg}</Text>
                    ) : null}
                </View>
            </GlassView>
        </GlassContainer>
    );
}

export default memo(FuelSummaryCard);

const styles = StyleSheet.create({
    cardGroup: {
        width: '100%',
    },
    card: {
        borderRadius: 28,
        overflow: 'hidden',
        shadowColor: 'transparent',
        shadowOffset: { width: 0, height: 0 },
        shadowOpacity: 0,
        shadowRadius: 0,
        elevation: 0,
    },
    contentBlock: {
        paddingHorizontal: 18,
        paddingTop: 16,
        paddingBottom: 14,
    },
    headerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        marginBottom: 8,
        paddingRight: 82,
    },
    headerContent: {
        flex: 1,
        minWidth: 0,
    },
    titleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        minWidth: 0,
    },
    ratingRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        flexShrink: 0,
    },
    ratingText: {
        fontSize: 13,
        fontWeight: '600',
    },
    rankBadge: {
        paddingHorizontal: 7,
        paddingVertical: 3,
        borderRadius: 9,
    },
    rankText: {
        fontSize: 12,
        fontWeight: '800',
    },
    cardTitle: {
        fontSize: 17,
        fontWeight: '700',
        flexShrink: 1,
        minWidth: 0,
        letterSpacing: -0.3,
    },
    priceBlock: {
        marginBottom: 6,
        paddingRight: 82,
    },
    gradeLabelRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginBottom: 1,
    },
    gradeLabelText: {
        fontSize: 11,
        fontWeight: '600',
        textTransform: 'uppercase',
        letterSpacing: 0.6,
        opacity: 0.55,
    },
    gradeOctaneText: {
        fontSize: 10,
        fontWeight: '500',
        opacity: 0.4,
        letterSpacing: 0.2,
    },
    priceRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    priceSticker: { flexShrink: 1 },
    outline: { ...StyleSheet.absoluteFillObject, color: '#FFF' },
    cardPrice: {
        color: '#000',
        fontSize: 28,
        fontWeight: '800',
        letterSpacing: -0.7,
    },
    perGallon: {
        fontSize: 13,
        fontWeight: '500',
        opacity: 0.45,
        letterSpacing: -0.1,
    },
    footerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
    },
    metaBlock: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        minWidth: 0,
        gap: 4,
    },
    metaSeparator: {
        fontSize: 12,
        fontWeight: '600',
        opacity: 0.45,
        marginHorizontal: 1,
    },
    metaClockIcon: {
        opacity: 0.6,
        marginLeft: 2,
    },
    cardMeta: {
        fontSize: 12,
        fontWeight: '500',
        opacity: 0.65,
    },
    cardNotice: {
        fontSize: 12,
        lineHeight: 18,
        marginTop: 10,
        marginBottom: 2,
        opacity: 0.88,
    },
    // Apple Maps-style "Go" pill — absolute top-right of the card content area
    inlineGo: { alignSelf: 'flex-start', marginBottom: 8 },
    vertical: { flexDirection: 'column', alignItems: 'flex-start' },
    goPressable: {
        position: 'absolute',
        top: 18,
        right: 18,
        zIndex: 10,
    },
    goButton: {
        backgroundColor: GO_BUTTON_GREEN,
        paddingVertical: 14,
        paddingHorizontal: 22,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    goButtonText: {
        color: '#FFFFFF',
        fontSize: 20,
        fontWeight: '700',
        letterSpacing: -0.2,
    },
});
