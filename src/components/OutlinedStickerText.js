import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

const outlineOffsets = [[-1, -1], [1, -1], [-1, 1], [1, 1]];

export default function OutlinedStickerText({ label, accessibilityLabel, style, maxWidth }) {
    return <View style={[styles.sticker, { maxWidth }]}>
        {outlineOffsets.map(([x, y]) => (
            <Text key={`${x},${y}`} accessible={false} accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants" numberOfLines={1}
                adjustsFontSizeToFit minimumFontScale={0.7}
                style={[style, styles.outline, { transform: [{ translateX: x }, { translateY: y }] }]}>
                {label}
            </Text>
        ))}
        <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}
            accessibilityLabel={accessibilityLabel} style={[style, styles.fill]}>{label}</Text>
    </View>;
}

const styles = StyleSheet.create({
    sticker: { flexShrink: 1 },
    outline: { ...StyleSheet.absoluteFillObject, color: '#000' },
    fill: { color: '#FFF' },
});
