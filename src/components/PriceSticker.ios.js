import React from 'react';
import { useWindowDimensions } from 'react-native';
import { Host } from '@expo/ui/swift-ui';
import { StationPriceSticker } from './native/StationStickers';
import { t } from '../localization';

// Use the same SwiftUI lettering as the cards inside a React Native layout.
export default function PriceSticker({ label, fontSize = 28, maxWidth }) {
    const { fontScale } = useWindowDimensions();
    return <Host matchContents ignoreSafeArea="all">
        <StationPriceSticker label={label} fontSize={fontSize * fontScale} maxWidth={maxWidth}
            spokenLabel={t('{price} per gallon', { price: label })} />
    </Host>;
}
