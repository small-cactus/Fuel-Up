import { t, language, relativeTime, distanceText } from '../../localization';
import React from 'react';
import { recordResearchInteraction } from '../../lib/researchInteractions';
import { requireNativeViewManager } from 'expo-modules-core';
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
    frame,
    glassEffect,
    layoutPriority,
    lineLimit,
    opacity,
    padding,
    shapes,
} from '@expo/ui/swift-ui/modifiers';
import { getFuelGradeMeta, resolveQuotePriceForFuelGrade } from '../../lib/fuelGrade';
import { createStationCardPresentation } from '../../lib/stationCardPresentation';

const StationWordmark = requireNativeViewManager('FuelUpMapKitRouting', 'StationWordmark');

const PRICE_BLUE_LIGHT = '#007AFF';
const PRICE_BLUE_DARK = '#0A84FF';
const GO_BUTTON_GREEN = '#34C759';

function formatRankLabel(rank) {
    if (language !== 'en') return String(rank);
    const mod100 = rank % 100;
    if (mod100 >= 11 && mod100 <= 13) return `${rank}th`;
    const mod10 = rank % 10;
    if (mod10 === 1) return `${rank}st`;
    if (mod10 === 2) return `${rank}nd`;
    if (mod10 === 3) return `${rank}rd`;
    return `${rank}th`;
}

export default function NativeStationCard({ station, rank, fuelGrade, isDark, themeColors, now,
    compact, wordmark, onNavigate, onGoTelemetry, onLayout, isRefreshing = false, errorMsg, emptyTitle, presentation, getStation }) {
    const { fontScale, width } = useWindowDimensions();
    const scale = Math.min(fontScale, 2);
    // Carousel insets and card padding take 68pt. Stack the controls when a
    // single line would compress the logo differently depending on the rating.
    const titleWidth = width - 68;
    const stacked = fontScale > 1.3 || (Boolean(wordmark) && titleWidth < 276 * scale);
    const grade = getFuelGradeMeta(fuelGrade);
    const card = presentation || createStationCardPresentation(station, fuelGrade, now, { distanceText, relativeTime });
    const { price, rating, details, detailsPrefix, ageText } = card;
    const name = card.name || emptyTitle || t('Cheapest Nearby');
    const canNavigate = typeof onNavigate === 'function' && card.canNavigate;
    const priceColor = isDark ? PRICE_BLUE_DARK : PRICE_BLUE_LIGHT;
    const text = (size, weight = 'medium', color = themeColors.text) => [
        font({ size: size * scale, weight }),
        foregroundStyle(color),
        fixedSize({ horizontal: false, vertical: true }),
    ];
    const Header = stacked ? VStack : HStack;
    const PriceRow = stacked ? VStack : HStack;
    const TitleRow = stacked ? VStack : HStack;
    const dualPrices = card.hasDualPrices ? { primaryLabel: card.dualPrimaryLabel, primaryPrice: card.dualPrimaryPrice, e85Price: card.dualE85Price } : null;
    const dualPriceSize = stacked ? (compact ? 28 : 36) * scale : Math.min(30 * scale, (width - 84) / 9);
    const priceSize = Math.min((compact ? 26 : 32) * scale, (width - 148) / 3.8);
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
        <PriceRow alignment={stacked ? 'leading' : 'firstTextBaseline'} spacing={5}>
            <Text modifiers={[font({ size: priceSize, weight: 'heavy' }), foregroundStyle(priceColor), lineLimit(1)]}>
                ${price.toFixed(2)}
            </Text>
            <Text modifiers={text(14, 'medium', themeColors.textOpacity)}>/ gal</Text>
        </PriceRow>
    ) : (
        <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>
            {card.hasStation ? t('E85 available · Price unavailable') : isRefreshing ? t('Checking nearby prices…') : t('Price unavailable')}
        </Text>
    );

    const gradeRow = (
        <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>
            {t(grade.label)}{grade.octane !== grade.label ? ` ${grade.octane}` : ''}
        </Text>
    );

    const isTopThree = Number.isFinite(rank) && rank >= 1 && rank <= 3;
    const medalColor = rank === 1 ? themeColors.text : rank === 2 ? '#8f8f8f' : '#CD7F32';
    const rankColumnWidth = 42 * scale;
    // Reserve the rank column, trailing laurel, and gaps even at large text sizes.
    const wordmarkWidth = Math.max(1, Math.min(92 * scale, titleWidth - 64 * scale));
    const wordmarkView = wordmark && (
        <StationWordmark artwork={wordmark} stationName={name} scale={scale} slotWidth={wordmarkWidth} />
    );
    const trailingLaurel = isTopThree && <Image systemName="laurel.trailing" size={26 * scale} color={medalColor} />;
    const rankModifiers = [fixedSize()];
    if (wordmark) {
        rankModifiers.push(frame({ width: rankColumnWidth, alignment: 'leading' }));
    } else if (presentation && !stacked) {
        rankModifiers.push(frame({ width: 54 * scale, alignment: 'leading' }));
    }
    const rankBadge = showRankBadge ? (
        <HStack alignment="center" spacing={0} modifiers={rankModifiers}>
            {isTopThree && <Image systemName="laurel.leading" size={26 * scale} color={medalColor} />}
            <Text modifiers={[
                font({ size: (isTopThree ? 15 : 13) * scale, weight: 'semibold', design: 'rounded' }),
                foregroundStyle(isTopThree ? medalColor : themeColors.textOpacity),
                fixedSize({ horizontal: true, vertical: true }),
            ]}>
                {formatRankLabel(rank)}
            </Text>
            {!wordmark && trailingLaurel}
        </HStack>
    ) : null;
    const stationTitle = wordmarkView ? (
        <HStack alignment="center" spacing={2 * scale}>
            {rankBadge || <Spacer minLength={0} modifiers={[frame({ width: rankColumnWidth })]} />}
            {wordmarkView}
            {showRankBadge && trailingLaurel}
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
                    padding({ horizontal: 18, vertical: compact ? 12 : 16 }),
                    glassEffect({ glass: { variant: 'regular' }, shape: 'roundedRectangle', cornerRadius: 28 }),
                ]}
            >
                <VStack alignment="leading" spacing={compact ? 4 : 7} modifiers={[layoutPriority(1)]}>
                    <Header alignment={stacked ? 'leading' : 'top'} spacing={12}>
                        <VStack alignment="leading" spacing={compact ? 3 : 6} modifiers={[layoutPriority(1)]}>
                            <TitleRow alignment={stacked ? 'leading' : 'center'} spacing={7}>
                                {!wordmark && rankBadge}
                                {stationTitle}
                                {rating && (
                                    <HStack alignment="center" spacing={3} modifiers={[fixedSize({ horizontal: true, vertical: true })]}>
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
                                <VStack alignment="leading" spacing={2}>
                                    {gradeRow}
                                    {singlePriceView}
                                </VStack>
                            )}
                            {dualPrices && gradeRow}
                        </VStack>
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

                    {dualPrices && (
                        <PriceRow alignment={stacked ? 'leading' : 'top'} spacing={stacked ? 8 : 20}>
                            {[[dualPrices.primaryLabel, dualPrices.primaryPrice], ['E85', dualPrices.e85Price]].map(([label, value]) => (
                                <VStack key={label} alignment="leading" spacing={2}>
                                    <Text modifiers={text(12, 'semibold', themeColors.textOpacity)}>{label}</Text>
                                    <HStack alignment="firstTextBaseline" spacing={3}>
                                        <Text modifiers={[
                                            font({ size: dualPriceSize, weight: 'heavy' }),
                                            foregroundStyle(priceColor),
                                            lineLimit(1),
                                            accessibilityLabel(`${label}: ${t('{price} per gallon', { price: value === '—' ? t('Price unavailable') : value })}`),
                                        ]}>
                                            {value}
                                        </Text>
                                        {value !== '—' && <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>/ gal</Text>}
                                    </HStack>
                                </VStack>
                            ))}
                        </PriceRow>
                    )}

                    {!compact && card.address ? (
                        <Text modifiers={text(13.5, 'medium', themeColors.textOpacity)}>{card.address}</Text>
                    ) : null}

                    {!compact && hasSplitFooter ? (
                        <FooterRow alignment={wrapFooter ? 'leading' : 'center'} spacing={wrapFooter ? 3 : 5}>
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
                                <HStack alignment="center" spacing={4} modifiers={[fixedSize({ horizontal: true, vertical: true })]}>
                                    <Image systemName="clock.fill" size={11 * scale} color={themeColors.textOpacity} />
                                    <Text modifiers={[
                                        font({ size: 12 * scale, weight: 'medium' }),
                                        foregroundStyle(themeColors.textOpacity),
                                        fixedSize({ horizontal: true, vertical: true }),
                                    ]}>
                                        {ageText}
                                    </Text>
                                </HStack>
                            ) : null}
                        </FooterRow>
                    ) : !compact && details ? (
                        <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>{details}</Text>
                    ) : null}

                    {errorMsg ? <Text modifiers={text(12, 'medium', themeColors.textOpacity)}>{errorMsg}</Text> : null}
                </VStack>
                <Spacer minLength={0} />
            </HStack>
        </Host>
    );
}
