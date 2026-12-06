import React from 'react';
import { Platform, Pressable, StyleSheet, Text as RNText, View, useWindowDimensions } from 'react-native';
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
// Follows AGENTS.md: zero borders on Liquid Glass, native SwiftUI glass button,
// full dark/light theme support, single tap switches between highway corridor and nearby search.
export default function HighwayCorridorPill({
    roadName,
    corridorLengthMiles,
    stationCount,
    enabled,
    isDark,
    onToggle,
}) {
    const { fontScale } = useWindowDimensions();
    const miles = Number.isFinite(corridorLengthMiles) && corridorLengthMiles > 0
        ? Math.round(corridorLengthMiles)
        : null;
    const road = roadName || 'Highway';

    const title = enabled
        ? (miles ? `${road} · ${miles} mi ahead` : `${road} · Ahead`)
        : `Resume ${road}`;
    const icon = enabled ? 'road.lanes' : 'location.north.line.fill';
    const accentColor = isDark ? '#4DA3FF' : '#007AFF';
    const textColor = enabled ? (isDark ? '#FFFFFF' : '#000000') : accentColor;
    const a11yLabel = enabled
        ? `${road} highway search active, showing ${stationCount || 0} stations ahead`
        : `Standard nearby search active while on ${road}`;
    const a11yHint = enabled
        ? 'Tap to switch back to standard nearby radius'
        : 'Tap to search ahead along this highway';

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
            <Host ignoreSafeArea="all" matchContents colorScheme={isDark ? 'dark' : 'light'}>
                <Button
                    testID="highway-corridor-pill"
                    onPress={onToggle}
                    label={title}
                    systemImage={icon}
                    modifiers={[
                        buttonStyle('glass'),
                        controlSize('small'),
                        tint(accentColor),
                        fixedSize({ horizontal: true, vertical: true }),
                        font({ size: 13 * Math.min(fontScale, 1.5), weight: 'semibold' }),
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
