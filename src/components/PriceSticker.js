import React from 'react';
import { StyleSheet } from 'react-native';
import { t } from '../localization';
import OutlinedStickerText from './OutlinedStickerText';

export default function PriceSticker({ label, fontSize, maxWidth }) {
    return <OutlinedStickerText label={label} maxWidth={maxWidth}
        accessibilityLabel={t('{price} per gallon', { price: label })}
        style={[styles.cardPrice, fontSize !== undefined && { fontSize }]} />;
}

const styles = StyleSheet.create({
    cardPrice: { fontSize: 28, fontWeight: '800', letterSpacing: -0.7 },
});
