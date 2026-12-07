import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { t } from '../localization';

const outlineOffsets = [[-1, -1], [1, -1], [-1, 1], [1, 1]];

export default function PriceSticker({ label, fontSize, maxWidth }) {
    const size = fontSize === undefined ? undefined : { fontSize };
    return <View style={[styles.sticker, { maxWidth }]}>
        {outlineOffsets.map(([x, y]) => (
            <Text key={`${x},${y}`} accessible={false} accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants" numberOfLines={1}
                adjustsFontSizeToFit minimumFontScale={0.7}
                style={[styles.cardPrice, size, styles.outline, { transform: [{ translateX: x }, { translateY: y }] }]}>
                {label}
            </Text>
        ))}
        <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}
            accessibilityLabel={t('{price} per gallon', { price: label })} style={[styles.cardPrice, size]}>{label}</Text>
    </View>;
}

const styles = StyleSheet.create({
    sticker: { flexShrink: 1 },
    outline: { ...StyleSheet.absoluteFillObject, color: '#FFF' },
    cardPrice: { color: '#000', fontSize: 28, fontFamily: 'ui-rounded', fontWeight: '800', letterSpacing: -0.7 },
});
