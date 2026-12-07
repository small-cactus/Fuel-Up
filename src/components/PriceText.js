import React from 'react';
import { StyleSheet, Text } from 'react-native';
import { t } from '../localization';

export default function PriceText({ label, color, fontSize, maxWidth }) {
    return (
        <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}
            accessibilityLabel={t('{price} per gallon', { price: label })}
            style={[styles.cardPrice, { color, maxWidth }, fontSize != null && { fontSize }]}>
            {label}
        </Text>
    );
}

const styles = StyleSheet.create({
    cardPrice: { flexShrink: 1, fontSize: 28, fontFamily: 'ui-rounded', fontWeight: '800', letterSpacing: -0.7 },
});
