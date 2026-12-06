import { t, formatRankLabel, relativeTime } from '../../localization';
import React from 'react';
import { Image, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { GlassView } from 'expo-glass-effect';
import { SymbolView } from 'expo-symbols';
import { stationWordmark } from '../../lib/stationWordmark.cjs';

// Metro includes the existing sticker files only on platforms without the native iOS bundle.
const wordmarks = require.context('../../../modules/fuel-up-map-kit-routing/ios/Resources/StationWordmarks', false, /\.png$/);

export default function TrendLeaderboard({ stations, gradeLabel, updatedLabel, isDark, themeColors, national = false }) {
    const { fontScale } = useWindowDimensions();
    const scale = Math.min(fontScale, 2);
    const logoScale = 1.3 * scale;
    const stacked = fontScale > 1.3;
    const textColor = { color: themeColors.text };
    const secondaryColor = { color: themeColors.textOpacity };
    return (
        <GlassView style={styles.card} glassEffectStyle="regular" tintColor={isDark ? '#101010ff' : '#FFFFFF'}>
            <View style={[styles.header, (stacked || national) && styles.stacked]}>
                <Text maxFontSizeMultiplier={2} accessibilityRole="header" style={[styles.title, textColor, { fontWeight: isDark ? '700' : '800' }]}>{national ? t('Cheapest {grade}', { grade: gradeLabel }) : t('{grade} Leaderboard', { grade: gradeLabel })}</Text>
                <Text style={[styles.updated, secondaryColor]}>{national ? t("United States · Last 24 hours") : t('Latest report {time}', { time: updatedLabel })}</Text>
            </View>
            {stations.map((station, index) => {
                const name = station.name || t("Unknown Station");
                const artwork = stationWordmark(station);
                const source = artwork && wordmarks(`./wordmark-${artwork}.png`);
                const size = source && Image.resolveAssetSource?.(source);
                const logoWidth = size?.height ? Math.min(92, 36 * size.width / size.height) : 92;
                const shift = Number(station.rankShift) || 0;
                const shiftColor = shift > 0 ? '#51CF66' : shift < 0 ? '#FF6B6B' : themeColors.textOpacity;
                return (
                    <View key={station.stationId} style={[
                        styles.row,
                        stacked && styles.stacked,
                        index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: isDark ? '#333' : '#EEE' },
                    ]}>
                        <View style={[styles.details, stacked && styles.fullWidth]}>
                            <View style={styles.nameRow}>
                                <Text maxFontSizeMultiplier={2} style={styles.rank}>{formatRankLabel(index + 1)}</Text>
                                {source ? <Image source={source} accessibilityLabel={name} accessible resizeMode="contain"
                                    style={{ width: logoWidth * logoScale, height: 36 * logoScale, flexShrink: 1 }} />
                                    : <Text style={[styles.name, textColor, { fontWeight: isDark ? '600' : '700' }]}>{name}</Text>}
                            </View>
                            <View style={[styles.addressRow, stacked && styles.stacked]}>
                                <Text style={[styles.address, secondaryColor]}>{national ? station.address : station.address?.split(',')[0]}</Text>
                                {!national && Number.isFinite(station.distanceMiles) && (
                                    <View style={styles.distance}>
                                        {!stacked && <Text style={[styles.address, secondaryColor]}>·</Text>}
                                        <SymbolView name="car.fill" tintColor={themeColors.textOpacity} size={18} />
                                        <Text style={[styles.address, styles.numeric, secondaryColor]}>{station.distanceMiles.toFixed(1)} mi</Text>
                                    </View>
                                )}
                            </View>
                        </View>
                        <View style={[styles.priceColumn, stacked && styles.priceRow]}>
                            <Text style={[styles.price, styles.numeric, textColor, { fontWeight: isDark ? '700' : '800' }]}>${station.latestPrice.toFixed(2)}</Text>
                            {(station.paymentType === 'cash' || station.allPrices?._payment?.[station.fuelType]?.selected === 'cash') && <Text style={[styles.updated, secondaryColor]}>{t("Cash")}</Text>}
                            {national ? <Text style={[styles.updated, secondaryColor]}>{relativeTime(station.updatedAt)}</Text> : <View style={styles.shift}>
                                {shift !== 0 && <SymbolView name={shift > 0 ? 'arrow.up' : 'arrow.down'} tintColor={shiftColor} size={13} weight="bold" />}
                                <Text style={[styles.numeric, { fontSize: 13, fontWeight: '600', color: shiftColor }]}>{shift === 0 ? '—' : Math.abs(shift)}</Text>
                            </View>}
                        </View>
                    </View>
                );
            })}
        </GlassView>
    );
}

const styles = StyleSheet.create({
    card: { borderRadius: 24, padding: 24, overflow: 'hidden' },
    header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 16 },
    title: { fontSize: 19, letterSpacing: -0.5, flexShrink: 1 },
    updated: { fontSize: 13, fontWeight: '500', flexShrink: 1 },
    row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 14, gap: 16 },
    details: { flex: 1, minWidth: 0 },
    nameRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
    name: { fontSize: 16, letterSpacing: -0.3, flexShrink: 1 },
    rank: { fontSize: 23, fontWeight: '900', fontStyle: 'italic', color: '#152638', backgroundColor: '#FFF',
        paddingHorizontal: 4, borderRadius: 5, overflow: 'hidden' },
    addressRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    address: { fontSize: 14, fontWeight: '500', flexShrink: 1 },
    distance: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 },
    priceColumn: { alignItems: 'flex-end', gap: 4 },
    price: { fontSize: 17, letterSpacing: -0.5 },
    shift: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    numeric: { fontFamily: 'ui-rounded' },
    stacked: { flexDirection: 'column', alignItems: 'flex-start', gap: 8 },
    fullWidth: { flex: 0, width: '100%' },
    priceRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 16 },
});
