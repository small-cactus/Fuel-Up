import React from 'react';
import { Platform, Pressable, StyleSheet, Text as RNText, View, useWindowDimensions } from 'react-native';
import { t } from '../../localization';
import { Host, Button } from '@expo/ui/swift-ui';
import {
    accessibilityHint,
    accessibilityLabel,
    buttonStyle,
    controlSize,
    fixedSize,
    font,
    foregroundStyle,
    tint,
} from '@expo/ui/swift-ui/modifiers';

// Native iOS Liquid Glass pill shown while cruising on an interstate/highway.
// Phrased as "Traveling along <Road>" so it never implies Fuel Up knows the driver's destination.
// Follows AGENTS.md: zero borders on Liquid Glass, native SwiftUI glass button, dark/light support.
export default function HighwayCorridorPill({
    roadName,
    stationCount,
    enabled,
    isDark,
    onToggle,
}) {
    const { width, fontScale } = useWindowDimensions();
    const cleanedRoad = typeof roadName === 'string' ? roadName.trim() : '';
    const hasSpecificRoad = cleanedRoad.length > 0 && cleanedRoad.toLowerCase() !== 'highway';

    const title = enabled
        ? (hasSpecificRoad ? t('Traveling along {road}', { road: cleanedRoad }) : t('Traveling along highway'))
        : (hasSpecificRoad ? t('Search along {road}', { road: cleanedRoad }) : t('Search along highway'));
    const icon = enabled ? 'road.lanes' : 'location.north.line.fill';
    const accentColor = isDark ? '#4DA3FF' : '#007AFF';
    const textColor = enabled ? (isDark ? '#FFFFFF' : '#000000') : accentColor;
    const a11yLabel = enabled
        ? t('{title}, showing {count} stations ahead', { title, count: stationCount || 0 })
        : t('Standard nearby search active while on {road}', { road: cleanedRoad || t('highway') });
    const a11yHint = enabled
        ? t('Tap to switch back to standard nearby radius')
        : t('Tap to search ahead along this highway');

    if (Platform.OS !== 'ios') {
        return (
            <View pointerEvents="box-none" style={styles.wrap}>
                <Pressable
                    onPress={onToggle}
                    accessibilityRole="button"
                    accessibilityLabel={a11yLabel}
                    accessibilityHint={a11yHint}
                    style={[
                        styles.fallbackPill,
                        { backgroundColor: isDark ? 'rgba(28,28,30,0.92)' : 'rgba(255,255,255,0.92)' },
                    ]}
                >
                    <RNText style={[styles.fallbackText, { color: textColor }]}>{title}</RNText>
                </Pressable>
            </View>
        );
    }

    return (
        <View pointerEvents="box-none" style={styles.wrap}>
            <Host ignoreSafeArea="all" matchContents={fontScale > 1.3 ? { vertical: true } : true} style={fontScale > 1.3 ? { width: width - 32 } : undefined} colorScheme={isDark ? 'dark' : 'light'}>
                <Button
                    testID="highway-corridor-pill"
                    onPress={onToggle}
                    label={title}
                    systemImage={icon}
                    modifiers={[
                        buttonStyle('glass'),
                        controlSize('small'),
                        tint(accentColor),
                        fixedSize({ horizontal: fontScale <= 1.3, vertical: true }),
                        font({ size: 13 * fontScale, weight: 'semibold' }),
                        foregroundStyle(textColor),
                        accessibilityLabel(a11yLabel),
                        accessibilityHint(a11yHint),
                    ]}
                />
            </Host>
        </View>
    );
}

const styles = StyleSheet.create({
    wrap: {
        marginTop: 6,
        alignItems: 'center',
    },
    fallbackPill: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 18,
    },
    fallbackText: {
        fontSize: 13,
        fontWeight: '600',
    },
});
