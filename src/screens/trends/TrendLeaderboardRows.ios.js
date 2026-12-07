import { t, formatRankLabel, relativeTime } from '../../localization';
import React from 'react';
import { stationWordmark } from '../../lib/stationWordmark.cjs';
import { trendLaurelColor } from './trendLaurelColor';
import NativePriceText from '../../components/native/NativePriceText';
import { StationRankSticker, StationWordmark } from '../../components/native/StationStickers';
import { useWindowDimensions } from 'react-native';
import { Host, VStack, HStack, Text, Image, Spacer, Divider } from '@expo/ui/swift-ui';
import { font, foregroundStyle, frame, padding, glassEffect, fixedSize, layoutPriority } from '@expo/ui/swift-ui/modifiers';

// One SwiftUI host owns the card, its glass surface, and all row layout.
export default function TrendLeaderboard({ stations, gradeLabel, updatedLabel, isDark, themeColors, national = false }) {
    const { fontScale, width } = useWindowDimensions();
    const scale = fontScale;
    const logoScale = 1.3 * fontScale;
    const stacked = fontScale > 1.3;
    const laurelWidth = 18 * scale;
    const HeaderStack = stacked || national ? VStack : HStack;
    const RowStack = stacked ? VStack : HStack;
    const NameStack = stacked ? VStack : HStack;
    const secondary = themeColors.textOpacity;
    const text = (size, weight = 'medium', color = themeColors.text, rounded = false) => [
        font({ size: size * scale, weight, design: rounded ? 'rounded' : 'default' }),
        foregroundStyle(color),
        fixedSize({ horizontal: false, vertical: true }),
    ];

    return (
        <Host ignoreSafeArea="all" matchContents={{ vertical: true }} colorScheme={isDark ? 'dark' : 'light'} style={{ width: '100%' }}>
            <VStack alignment="leading" spacing={0} modifiers={[
                fixedSize({ horizontal: false, vertical: true }),
                padding({ all: 24 }),
                glassEffect({ glass: { variant: 'regular' }, shape: 'roundedRectangle', cornerRadius: 24 }),
            ]}>
                <HeaderStack alignment={stacked || national ? 'leading' : 'center'} spacing={12} modifiers={[padding({ bottom: 16 })]}>
                    <Text modifiers={text(19, isDark ? 'bold' : 'heavy')}>
                        {national || fontScale > 2 ? t('Cheapest {grade}', { grade: gradeLabel }) : t('{grade} Leaderboard', { grade: gradeLabel })}
                    </Text>
                    {!stacked && !national && <Spacer />}
                    <Text modifiers={text(13, 'medium', secondary)}>
                        {national ? t("United States · Last 24 hours") : t('Latest report {time}', { time: updatedLabel })}
                    </Text>
                </HeaderStack>
                {stations.map((station, index) => {
                    const name = station.name || t("Unknown Station");
                    const artwork = stationWordmark(station);
                    const rank = index + 1;
                    const laurelColor = trendLaurelColor(rank, themeColors.text);
                    const badgeWidth = 42 * scale + (laurelColor ? 2 * laurelWidth : 0);
                    const titleWidth = width - 80 - (stacked ? 0 : badgeWidth + 6 * scale + 24 + 66 * scale);
                    const logoWidth = Math.max(1, Math.min(92 * logoScale, titleWidth));
                    const price = `$${station.latestPrice.toFixed(2)}`;
                    const shift = Number(station.rankShift) || 0;
                    const shiftColor = shift > 0 ? '#51CF66' : shift < 0 ? '#FF6B6B' : secondary;

                    return (
                        <VStack key={station.stationId} alignment="leading" spacing={0}>
                            {index > 0 && <Divider />}
                            <RowStack alignment={stacked ? 'leading' : 'center'} spacing={16} modifiers={[padding({ vertical: 14 })]}>
                                <VStack alignment="leading" spacing={4}>
                                    <NameStack alignment={stacked ? 'leading' : 'center'} spacing={6 * scale}>
                                        <HStack spacing={0} modifiers={[fixedSize()]}>
                                            {laurelColor && <Image systemName="laurel.leading" size={30 * scale} color={laurelColor} modifiers={[frame({ width: laurelWidth })]} />}
                                            <StationRankSticker label={formatRankLabel(rank)} scale={scale} />
                                            {laurelColor && <Image systemName="laurel.trailing" size={30 * scale} color={laurelColor} modifiers={[frame({ width: laurelWidth })]} />}
                                        </HStack>
                                        {artwork
                                            ? <StationWordmark artwork={artwork} stationName={name} scale={logoScale} slotWidth={logoWidth} />
                                            : <Text modifiers={text(16, isDark ? 'semibold' : 'bold')}>{name}</Text>}
                                    </NameStack>
                                    <NameStack alignment={stacked ? 'leading' : 'center'} spacing={6}>
                                        <Text modifiers={text(14, 'medium', secondary)}>{national ? station.address : station.address?.split(',')[0]}</Text>
                                        {!national && Number.isFinite(station.distanceMiles) && (
                                            <HStack spacing={4} modifiers={[fixedSize()]}>
                                                {!stacked && <Text modifiers={text(14, 'medium', secondary)}>·</Text>}
                                                <Image systemName="car.fill" size={18 * scale} color={secondary} />
                                                <Text modifiers={text(14, 'medium', secondary, true)}>{station.distanceMiles.toFixed(1)} mi</Text>
                                            </HStack>
                                        )}
                                    </NameStack>
                                </VStack>
                                {!stacked && <Spacer />}
                                <VStack alignment={stacked ? 'leading' : 'trailing'} spacing={4} modifiers={[layoutPriority(1)]}>
                                    <NativePriceText color={themeColors.text} label={price} fontSize={17 * scale}
                                        spokenLabel={t('{price} per gallon', { price })} />
                                    {(station.paymentType === 'cash' || station.allPrices?._payment?.[station.fuelType]?.selected === 'cash') && <Text modifiers={text(13, 'medium', secondary)}>{t("Cash")}</Text>}
                                    {national ? <Text modifiers={text(13, 'medium', secondary)}>{relativeTime(station.updatedAt)}</Text> : (
                                        <HStack spacing={2}>
                                            {shift !== 0 && <Image systemName={shift > 0 ? 'arrow.up' : 'arrow.down'} size={13 * scale} color={shiftColor} />}
                                            <Text modifiers={text(13, 'semibold', shiftColor, true)}>{shift === 0 ? '—' : Math.abs(shift)}</Text>
                                        </HStack>
                                    )}
                                </VStack>
                            </RowStack>
                        </VStack>
                    );
                })}
            </VStack>
        </Host>
    );
}
