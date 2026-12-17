import { t, formatRankLabel, relativeTime, driveTimeText } from '../../localization';
import React from 'react';
import { recordResearchInteraction } from '../../lib/researchInteractions';
import NativePriceText from './NativePriceText';
import { StationRankSticker, StationWordmark } from './StationStickers';
import { Platform, useWindowDimensions } from 'react-native';
import { Host, VStack, HStack, Text, Image, Spacer, Button, ProgressView, Divider } from '@expo/ui/swift-ui';
import {
    accessibilityLabel,
    background,
    buttonStyle,
    disabled,
    fixedSize,
    font,
    foregroundStyle,
    frame,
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
    const gradeLabel = t(grade.label);
    const Header = stacked ? VStack : HStack;
    const PriceRow = stacked ? VStack : HStack;
    const TitleRow = stacked ? VStack : HStack;
    const dualPrices = card.hasDualPrices ? { primaryLabel: gradeLabel || card.dualPrimaryLabel, primaryPrice: card.dualPrimaryPrice, e85Price: card.dualE85Price } : null;
    const dualPriceSize = stacked ? Math.min((compact ? 26 : 32) * scale, titleWidth / 4.2) : Math.min((compact ? 26 : 30) * scale, (width - 178) / 6.6);
    const priceSize = Math.min((compact ? 30 : 38) * scale, (stacked ? titleWidth - 38 * scale : width - 148) / 3.5);
    const showRankBadge = Number.isFinite(price) && Boolean(rank);
    const streetColor = isDark ? 'rgba(255,255,255,0.86)' : 'rgba(0,0,0,0.85)';
    const e85LabelColor = isDark ? '#FFD60A' : '#B8860B';
    const metaPrefix = [detailsPrefix, !dualPrices ? gradeLabel : null].filter(Boolean).join(' · ');
    const hasSplitFooter = Boolean(metaPrefix || ageText);
    const wrapFooter = stacked || metaPrefix.length > 36;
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
        <NativePriceText color={themeColors.text} label={`$${price.toFixed(2)}`} fontSize={priceSize}
            spokenLabel={t('{price} per gallon', { price: `$${price.toFixed(2)}` })} />
    ) : (
        <Text modifiers={text(13, 'medium', themeColors.textOpacity)}>
            {card.hasStation ? t('E85 available · Price unavailable') : isRefreshing ? t('Checking nearby prices…') : t('Price unavailable')}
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

    const dualPriceView = dualPrices ? (
        <PriceRow alignment={stacked ? 'leading' : 'center'} spacing={(stacked ? 10 : 14) * deviceScale}>
            <VStack alignment="leading" spacing={1 * deviceScale}>
                <NativePriceText color={themeColors.text} label={dualPrices.primaryPrice} fontSize={dualPriceSize} spokenLabel={dualPrices.primaryPrice === '—'
                    ? `${dualPrices.primaryLabel}: ${t('Price unavailable')}`
                    : `${dualPrices.primaryLabel}: ${t('{price} per gallon', { price: dualPrices.primaryPrice })}`} />
                <Text modifiers={text(12, 'semibold', themeColors.textOpacity)}>{dualPrices.primaryLabel}</Text>
            </VStack>
            {!stacked && <Divider modifiers={[frame({ height: 36 * scale })]} />}
            <VStack alignment="leading" spacing={1 * deviceScale}>
                <NativePriceText color={themeColors.text} label={dualPrices.e85Price} fontSize={dualPriceSize} spokenLabel={dualPrices.e85Price === '—'
                    ? `E85: ${t('Price unavailable')}`
                    : `E85: ${t('{price} per gallon', { price: dualPrices.e85Price })}`} />
                <Text modifiers={text(12, 'semibold', e85LabelColor)}>E85</Text>
            </VStack>
        </PriceRow>
    ) : null;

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
                <VStack alignment="leading" spacing={(compact ? 6 : 10) * deviceScale} modifiers={[layoutPriority(1)]}>
                    <Header alignment={stacked ? 'leading' : 'top'} spacing={12 * deviceScale}>
                        <VStack alignment="leading" spacing={(compact ? 5 : 8) * deviceScale} modifiers={[layoutPriority(1)]}>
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
                            {dualPrices ? dualPriceView : singlePriceView}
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

                    {(card.streetName || hasSplitFooter || details) ? (
                        <VStack alignment="leading" spacing={2 * deviceScale}>
                            {card.streetName ? (
                                <Text modifiers={[
                                    font({ size: 14 * scale, weight: 'semibold' }),
                                    foregroundStyle(streetColor),
                                    ...(stacked ? [fixedSize({ horizontal: false, vertical: true })] : [lineLimit(1)]),
                                ]}>
                                    {card.streetName}
                                </Text>
                            ) : null}
                            {hasSplitFooter ? (
                                <FooterRow alignment={wrapFooter ? 'leading' : 'center'} spacing={(wrapFooter ? 3 : 5) * deviceScale}>
                                    {metaPrefix ? (
                                        <Text modifiers={text(13, 'medium', themeColors.textOpacity)}>{metaPrefix}</Text>
                                    ) : null}
                                    {!wrapFooter && metaPrefix && ageText ? (
                                        <Text modifiers={[
                                            font({ size: 13 * scale, weight: 'semibold' }),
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
                                                font({ size: 13 * scale, weight: 'medium' }),
                                                foregroundStyle(themeColors.textOpacity),
                                                fixedSize({ horizontal: !stacked, vertical: true }),
                                            ]}>
                                                {ageText}
                                            </Text>
                                        </HStack>
                                    ) : null}
                                </FooterRow>
                            ) : details ? (
                                <Text modifiers={text(13, 'medium', themeColors.textOpacity)}>{details}</Text>
                            ) : null}
                        </VStack>
                    ) : null}

                    {errorMsg ? <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>{errorMsg}</Text> : null}
                </VStack>
                <Spacer minLength={0} />
            </HStack>
        </Host>
    );
}
