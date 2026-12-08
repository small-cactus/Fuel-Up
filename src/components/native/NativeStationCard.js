import { t, formatRankLabel, relativeTime, driveTimeText } from '../../localization';
import React from 'react';
import { recordResearchInteraction } from '../../lib/researchInteractions';
import NativePriceText from './NativePriceText';
import { StationRankSticker, StationWordmark } from './StationStickers';
import { Platform, useWindowDimensions } from 'react-native';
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
    layoutPriority,
    lineLimit,
    opacity,
    padding,
    shapes,
} from '@expo/ui/swift-ui/modifiers';
import { getFuelGradeMeta, resolveQuotePriceForFuelGrade } from '../../lib/fuelGrade';
import { createStationCardPresentation, stationCardDeviceScale } from '../../lib/stationCardPresentation';

const GO_BUTTON_GREEN = '#34C759';

export default function NativeStationCard({ station, rank, fuelGrade, isDark, themeColors, now,
    compact, wordmark, onNavigate, onGoTelemetry, onLayout, isRefreshing = false, errorMsg, emptyTitle, presentation, getStation }) {
    const { fontScale, width, height } = useWindowDimensions();
    const deviceScale = Platform.OS === 'ios' && !Platform.isPad
        ? stationCardDeviceScale(width, height) : 1;
    const scale = fontScale * deviceScale;
    const wordmarkScale = 1.15 * scale;
    // Discount both carousel insets and card padding. Stack the controls when a
    // single line would compress the logo differently depending on the rating.
    const horizontalPadding = 18 * deviceScale;
    const titleWidth = width - 32 - 2 * horizontalPadding;
    const stacked = fontScale > 1.3 || (Boolean(wordmark) && titleWidth < 290 * scale);
    const grade = getFuelGradeMeta(fuelGrade);
    const card = presentation || createStationCardPresentation(station, fuelGrade, now, { driveTimeText, relativeTime, t });
    const { price, rating, details, detailsPrefix, ageText } = card;
    const name = card.name || emptyTitle || t('Cheapest Nearby');
    const canNavigate = typeof onNavigate === 'function' && card.canNavigate;
    const text = (size, weight = 'medium', color = themeColors.text) => [
        font({ size: size * scale, weight }),
        foregroundStyle(color),
        fixedSize({ horizontal: false, vertical: true }),
    ];
    const Header = stacked ? VStack : HStack;
    const showFooter = !compact || stacked;
    const PriceRow = stacked ? VStack : HStack;
    const TitleRow = stacked ? VStack : HStack;
    const dualPrices = card.hasDualPrices ? { primaryLabel: card.dualPrimaryLabel, primaryPrice: card.dualPrimaryPrice, e85Price: card.dualE85Price } : null;
    const dualPriceSize = stacked ? Math.min((compact ? 28 : 36) * scale, titleWidth / 3.8) : Math.min(30 * scale, (width - 84) / 9);
    const priceSize = Math.min((compact ? 26 : 32) * scale, (stacked ? titleWidth - 38 * scale : width - 148) / 3.8);
    const showRankBadge = Number.isFinite(price) && Boolean(rank);
    const hasSplitFooter = Boolean(detailsPrefix || ageText);
    const wrapFooter = stacked || (typeof detailsPrefix === 'string' && detailsPrefix.length > 36);
    const FooterRow = wrapFooter ? VStack : HStack;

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
        <HStack alignment="center" spacing={5 * deviceScale}>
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
        <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>
            {t(grade.label)}{grade.octane !== grade.label ? ` ${grade.octane}` : ''}{card.streetName ? ` · ${card.streetName}` : ''}
        </Text>
    );

    const stickerSpacing = 6 * scale;
    const wordmarkWidth = Math.max(1, Math.min(92 * wordmarkScale, titleWidth - (showRankBadge ? 42 * scale + stickerSpacing : 0)));
    const wordmarkView = wordmark && (
        <StationWordmark artwork={wordmark} stationName={name} scale={wordmarkScale} slotWidth={wordmarkWidth} />
    );
    const rankBadge = showRankBadge ? <StationRankSticker label={formatRankLabel(rank)} scale={scale} /> : null;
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
            <HStack
                alignment="top"
                spacing={0}
                modifiers={[
                    fixedSize({ horizontal: false, vertical: true }),
                    padding({ horizontal: horizontalPadding, vertical: (compact ? 12 : 16) * deviceScale }),
                    glassEffect({ glass: { variant: 'regular' }, shape: 'roundedRectangle', cornerRadius: 28 }),
                ]}
            >
                <VStack alignment="leading" spacing={(compact ? 4 : 7) * deviceScale} modifiers={[layoutPriority(1)]}>
                    <Header alignment={stacked ? 'leading' : 'top'} spacing={12 * deviceScale}>
                        <VStack alignment="leading" spacing={(compact ? 3 : 6) * deviceScale} modifiers={[layoutPriority(1)]}>
                            <TitleRow alignment={stacked ? 'leading' : 'center'} spacing={wordmark && !stacked ? stickerSpacing : 7 * deviceScale}>
                                {!wordmark && rankBadge}
                                {stationTitle}
                                {rating && (
                                    <HStack alignment="center" spacing={3 * deviceScale} modifiers={[fixedSize({ horizontal: true, vertical: true })]}>
                                        <Image systemName="star.fill" size={12 * scale} color="#FFB800" />
                                        <Text modifiers={[
                                            font({ size: 13 * scale, weight: 'semibold' }),
                                            foregroundStyle(themeColors.text),
                                            fixedSize({ horizontal: true, vertical: true }),
                                        ]}>
                                            {rating}
                                        </Text>
                                    </HStack>
                                )}
                            </TitleRow>
                            {!dualPrices && (
                                <VStack alignment="leading" spacing={2 * deviceScale}>
                                    {gradeRow}
                                    {singlePriceView}
                                </VStack>
                            )}
                            {dualPrices && gradeRow}
                        </VStack>
                        {!stacked && <Spacer minLength={0} />}
                        <HStack alignment="center" spacing={8 * deviceScale} modifiers={[fixedSize({ horizontal: true, vertical: true })]}>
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
                                    padding({ vertical: 13 * deviceScale, horizontal: 22 * deviceScale }),
                                    background(GO_BUTTON_GREEN, shapes.roundedRectangle({ cornerRadius: 14, roundedCornerStyle: 'continuous' })),
                                    fixedSize({ horizontal: true, vertical: true }),
                                ]}>
                                    {t('Go')}
                                </Text>
                            </Button>
                        </HStack>
                    </Header>

                    {dualPrices && (
                        <PriceRow alignment={stacked ? 'leading' : 'top'} spacing={(stacked ? 8 : 20) * deviceScale}>
                            {[[dualPrices.primaryLabel, dualPrices.primaryPrice], ['E85', dualPrices.e85Price]].map(([label, value]) => (
                                <VStack key={label} alignment="leading" spacing={2 * deviceScale}>
                                    <Text modifiers={text(12, 'semibold', themeColors.textOpacity)}>{label}</Text>
                                    <PriceRow alignment={stacked ? 'leading' : 'center'} spacing={3 * deviceScale}>
                                        <NativePriceText color={themeColors.text} label={value} fontSize={dualPriceSize} spokenLabel={value === '—'
                                            ? `${label}: ${t('Price unavailable')}`
                                            : `${label}: ${t('{price} per gallon', { price: value })}`} />
                                        {value !== '—' && <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>/ gal</Text>}
                                    </PriceRow>
                                </VStack>
                            ))}
                        </PriceRow>
                    )}

                    {showFooter && hasSplitFooter ? (
                        <FooterRow alignment={wrapFooter ? 'leading' : 'center'} spacing={(wrapFooter ? 3 : 5) * deviceScale}>
                            {detailsPrefix ? (
                                <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>{detailsPrefix}</Text>
                            ) : null}
                            {!wrapFooter && detailsPrefix && ageText ? (
                                <Text modifiers={[
                                    font({ size: 12 * scale, weight: 'semibold' }),
                                    foregroundStyle(themeColors.textOpacity),
                                    fixedSize({ horizontal: true, vertical: true }),
                                ]}>
                                    ·
                                </Text>
                            ) : null}
                            {ageText ? (
                                <HStack alignment="center" spacing={4 * deviceScale} modifiers={[fixedSize({ horizontal: !stacked, vertical: true })]}>
                                    <Image systemName="clock.fill" size={11 * scale} color={themeColors.textOpacity} />
                                    <Text modifiers={[
                                        font({ size: 12 * scale, weight: 'medium' }),
                                        foregroundStyle(themeColors.textOpacity),
                                        fixedSize({ horizontal: !stacked, vertical: true }),
                                    ]}>
                                        {ageText}
                                    </Text>
                                </HStack>
                            ) : null}
                        </FooterRow>
                    ) : showFooter && details ? (
                        <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>{details}</Text>
                    ) : null}

                    {errorMsg ? <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>{errorMsg}</Text> : null}
                </VStack>
                <Spacer minLength={0} />
            </HStack>
        </Host>
    );
}
