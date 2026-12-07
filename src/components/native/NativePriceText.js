import React from 'react';
import { Text } from '@expo/ui/swift-ui';
import { accessibilityLabel, font, foregroundStyle, lineLimit } from '@expo/ui/swift-ui/modifiers';

export default function NativePriceText({ label, color, fontSize, spokenLabel }) {
    return (
        <Text modifiers={[
            font({ size: fontSize, weight: 'heavy', design: 'rounded' }),
            foregroundStyle(color),
            lineLimit(1),
            accessibilityLabel(spokenLabel),
        ]}>{label}</Text>
    );
}
