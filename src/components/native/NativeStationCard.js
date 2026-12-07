import { t, formatRankLabel, relativeTime, driveTimeText } from '../../localization';
import React from 'react';
import { recordResearchInteraction } from '../../lib/researchInteractions';
import NativePriceText from './NativePriceText';
import { StationRankSticker, StationWordmark } from './StationStickers';
import { useWindowDimensions } from 'react-native';
import { Host, VStack, HStack, Text, Image, Spacer, Button, ProgressView } from '@expo/ui/swift-ui';
import {
    accessibilityLabel,
    background,
    buttonStyle,
    disabled,
    fixedSize,
    font,
    foregroundStyle,
    glassEffect,
    multilineTextAlignment,
    lineLimit,
    opacity,
    padding,
    shapes,
} from '@expo/ui/swift-ui/modifiers';
import { getFuelGradeMeta, resolveQuotePriceForFuelGrade } from '../../lib/fuelGrade';
import { createStationCardPresentation } from '../../lib/stationCardPresentation';

const GO_BUTTON_GREEN = '#34C759';

export default function NativeStationCard({ station, rank, fuelGrade, isDark, themeColors, now,
    compact, wordmark, onNavigate, onGoTelemetry, onLayout, isRefreshing = false, errorMsg, emptyTitle, presentation, getStation }) {
    const { fontScale, width } = useWindowDimensions();
    const scale = fontScale;
    const wordmarkScale = 1.4 * scale;
    const rankScale = 1.3 * scale;
    // Carousel insets and card padding take 68pt. Stack the controls when a
    // single line would compress the logo differently depending on the rating.
    const titleWidth = width - 68;
    const stacked = fontScale > 1.3 || titleWidth < 270 * scale;
    const grade = getFuelGradeMeta(fuelGrade);
    const card = presentation || createStationCardPresentation(station, fuelGrade, now, { driveTimeText, relativeTime });
    const { price, rating, detailsPrefix, ageText } = card;
    const name = card.name || emptyTitle || t('Cheapest Nearby');
    const canNavigate = typeof onNavigate === 'function' && card.canNavigate;
    const text = (size, weight = 'medium', color = themeColors.text) => [
        font({ size: size * scale, weight }),
        foregroundStyle(color),
        fixedSize({ horizontal: false, vertical: true }),
    ];
    const Header = stacked ? VStack : HStack;
    const PriceRow = stacked ? VStack : HStack;
    const TitleRow = stacked ? VStack : HStack;
    const dualPrices = card.hasDualPrices ? { primaryLabel: card.dualPrimaryLabel, primaryPrice: card.dualPrimaryPrice, e85Price: card.dualE85Price } : null;
    const dualPriceSize = Math.min(42 * scale, (stacked ? titleWidth : (titleWidth - 16) / 2) / 3.3);
    const priceSize = Math.min((compact ? 42 : 54) * scale, (titleWidth - 38 * scale) / 3.3);
    const showRankBadge = Number.isFinite(price) && Boolean(rank);
    const detailsModifiers = text(13, 'medium', themeColors.textOpacity);

    const handleGoPress = async () => {
        const currentStation = getStation?.() || station;
        const currentPrice = resolveQuotePriceForFuelGrade(currentStation, fuelGrade);
        const extra = typeof onGoTelemetry === 'function'
            ? onGoTelemetry(currentStation, rank, fuelGrade, currentPrice) || {}
            : {};
        await recordResearchInteraction('station_go', {
            station: { ...currentStation, price: currentPrice },
            fuelGrade,
            rank,
            surface: 'station_card',
            ...extra,
        });
        onNavigate?.(currentStation);
    };

    const singlePriceView = Number.isFinite(price) ? (
        <HStack alignment="center" spacing={5}>
            <NativePriceText color={themeColors.text} label={`$${price.toFixed(2)}`} fontSize={priceSize}
                spokenLabel={t('{price} per gallon', { price: `$${price.toFixed(2)}` })} />
            <Text modifiers={text(14, 'medium', themeColors.textOpacity)}>/ gal</Text>
        </HStack>
    ) : (
        <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>
            {card.hasStation ? t('E85 available · Price unavailable') : isRefreshing ? t('Checking nearby prices…') : t('Price unavailable')}
        </Text>
    );

    const gradeRow = (
        <Text modifiers={detailsModifiers}>
            {t(grade.label)}{grade.octane !== grade.label ? ` ${grade.octane}` : ''}{card.streetName ? ` · ${card.streetName}` : ''}
        </Text>
    );

    const stickerSpacing = 6 * scale;
    const rankWidth = showRankBadge ? 42 * rankScale + stickerSpacing : 0;
    const controlWidth = stacked ? 0 : (86 + (rating ? 45 : 0) + (isRefreshing ? 28 : 0)) * scale;
    const wordmarkWidth = Math.max(1, Math.min(92 * wordmarkScale, titleWidth - rankWidth - controlWidth));
    const wordmarkView = wordmark && (
        <StationWordmark artwork={wordmark} stationName={name} scale={wordmarkScale} slotWidth={wordmarkWidth} />
    );
    const rankBadge = showRankBadge ? <StationRankSticker label={formatRankLabel(rank)} scale={rankScale} /> : null;
    const stationTitle = wordmarkView ? (
        <HStack alignment="center" spacing={stickerSpacing}>
            {rankBadge}
            {wordmarkView}
        </HStack>
    ) : (
        <Text modifiers={[
            font({ size: 17 * scale, weight: 'bold' }),
            foregroundStyle(themeColors.text),
            ...(stacked ? [fixedSize({ horizontal: false, vertical: true })] : [lineLimit(1)]),
        ]}>
            {name}
        </Text>
    );

    return (
        <Host
            ignoreSafeArea="all"
            matchContents={{ vertical: true }}
            colorScheme={isDark ? 'dark' : 'light'}
            style={{ width: '100%' }}
            onLayoutContent={event => onLayout?.({ nativeEvent: { layout: event.nativeEvent } })}
        >
            <VStack
                alignment="leading"
                spacing={compact ? 4 : 7}
                modifiers={[
                    fixedSize({ horizontal: false, vertical: true }),
                    padding({ horizontal: 18, vertical: compact ? 12 : 16 }),
                    glassEffect({ glass: { variant: 'regular' }, shape: 'roundedRectangle', cornerRadius: 28 }),
                ]}
            >
                <Header alignment={stacked ? 'leading' : 'center'} spacing={8}>
                    <TitleRow alignment={stacked ? 'leading' : 'center'} spacing={wordmark && !stacked ? stickerSpacing : 7}>
                        {!wordmark && rankBadge}
                        {stationTitle}
                        {rating && (
                            <HStack alignment="center" spacing={3} modifiers={[fixedSize({ horizontal: true, vertical: true })]}>
                                <Image systemName="star.fill" size={14 * scale} color="#FFB800" />
                                <Text modifiers={[
                                    font({ size: 15 * scale, weight: 'semibold' }),
                                    foregroundStyle(themeColors.text),
                                    fixedSize({ horizontal: true, vertical: true }),
                                ]}>
                                    {rating}
                                </Text>
                            </HStack>
                        )}
                    </TitleRow>
                    {!stacked && <Spacer minLength={0} />}
                    <HStack alignment="center" spacing={8} modifiers={[fixedSize({ horizontal: true, vertical: true })]}>
                        {isRefreshing && <ProgressView />}
                        <Button
                            onPress={handleGoPress}
                            modifiers={[
                                buttonStyle('plain'),
                                disabled(!canNavigate),
                                opacity(canNavigate ? 1 : 0.45),
                                accessibilityLabel(t('Navigate to {station}', { station: name })),
                            ]}
                        >
                            <Text modifiers={[
                                font({ size: 20 * scale, weight: 'bold' }),
                                foregroundStyle('#FFFFFF'),
                                padding({ vertical: 13, horizontal: 22 }),
                                background(GO_BUTTON_GREEN, shapes.roundedRectangle({ cornerRadius: 14, roundedCornerStyle: 'continuous' })),
                                fixedSize({ horizontal: true, vertical: true }),
                            ]}>
                                {t('Go')}
                            </Text>
                        </Button>
                    </HStack>
                </Header>

                {dualPrices ? (
                    <PriceRow alignment={stacked ? 'leading' : 'top'} spacing={stacked ? 8 : 16}>
                        {[[dualPrices.primaryLabel, dualPrices.primaryPrice], ['E85', dualPrices.e85Price]].map(([label, value]) => (
                            <VStack key={label} alignment="leading" spacing={2}>
                                <NativePriceText color={themeColors.text} label={value} fontSize={dualPriceSize} spokenLabel={value === '—'
                                    ? `${label}: ${t('Price unavailable')}`
                                    : `${label}: ${t('{price} per gallon', { price: value })}`} />
                                <Text modifiers={detailsModifiers}>{label}{value !== '—' ? ' / gal' : ''}</Text>
                            </VStack>
                        ))}
                    </PriceRow>
                ) : singlePriceView}

                <PriceRow alignment={stacked ? 'leading' : 'top'} spacing={6}>
                    {dualPrices ? card.streetName && <Text modifiers={detailsModifiers}>{card.streetName}</Text> : gradeRow}
                    {!stacked && <Spacer minLength={4} />}
                    {(detailsPrefix || ageText) && (
                        <HStack alignment="top" spacing={0}>
                            {stacked && <Spacer minLength={0} />}
                            <VStack alignment="trailing" spacing={3}>
                                {detailsPrefix && <Text modifiers={[...detailsModifiers, multilineTextAlignment('trailing')]}>{detailsPrefix}</Text>}
                                {ageText && (
                                    <HStack alignment="center" spacing={4}>
                                        <Image systemName="clock.fill" size={12 * scale} color={themeColors.textOpacity} />
                                        <Text modifiers={[...detailsModifiers, multilineTextAlignment('trailing')]}>{ageText}</Text>
                                    </HStack>
                                )}
                            </VStack>
                        </HStack>
                    )}
                </PriceRow>

                {errorMsg ? <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>{errorMsg}</Text> : null}
            </VStack>
        </Host>
    );
}
