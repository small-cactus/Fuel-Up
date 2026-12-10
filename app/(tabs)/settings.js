import { trackInstallationEvent } from '../../src/lib/installationTelemetry';
import { reviewPromptController } from '../../src/lib/reviewPromptEngine';
import { checkRefreshAfterGoBounce, firstSessionTracker } from '../../src/lib/productTelemetry';
import { t } from '../../src/localization';
import React, { useEffect, useRef, useState } from 'react';
import * as Notifications from 'expo-notifications';
import { clearPriceWatch } from '../../src/lib/priceWatchClient';
import { AppState, Alert, Linking, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAppActions } from '../../src/AppStateContext';
import { usePreferences } from '../../src/PreferencesContext';
import { clearFuelPriceCache } from '../../src/services/fuel';
import { clearTrendDataCache } from '../../src/services/fuel/trends';
import { useTheme } from '../../src/ThemeContext';
import TopCanopy from '../../src/components/TopCanopy';
import FuelUpHeaderLogo from '../../src/components/FuelUpHeaderLogo';
import NativeSettingsForm from '../../src/components/settings/NativeSettingsForm';
import {
    enablePredictiveTrackingAsync,
    getPredictiveTrackingPermissionStateAsync,
    openPredictiveTrackingSettingsAsync,
} from '../../src/lib/predictiveTrackingAccess';

const TOP_CANOPY_HEIGHT = 44;

function noThrow(promise) {
    promise.catch(() => { });
}

export default function SettingsScreen() {
    const insets = useSafeAreaInsets();
    const router = useRouter();
    const { isDark, themeMode, setThemeMode, themeColors } = useTheme();
    const { requestFuelReset, setFuelDebugState } = useAppActions();
    const { preferences, updatePreference, resetOnboarding } = usePreferences();
    const [trackingPermissionState, setTrackingPermissionState] = useState(null);
    const mountedRef = useRef(false);
    const permissionRevisionRef = useRef(0);
    const reviewingPermissionsRef = useRef(false);
    const resettingFuelRef = useRef(false);

    const canopyEdgeLine = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.05)';
    const topCanopyHeight = insets.top + TOP_CANOPY_HEIGHT;

    useEffect(() => {
        let isActive = true;
        mountedRef.current = true;

        const refreshPermissions = async () => {
            if (reviewingPermissionsRef.current) return;
            const revision = ++permissionRevisionRef.current;
            try {
                const nextPermissionState = await getPredictiveTrackingPermissionStateAsync();
                if (isActive && revision === permissionRevisionRef.current) setTrackingPermissionState(nextPermissionState);
            } catch {
                if (isActive && revision === permissionRevisionRef.current) setTrackingPermissionState(null);
            }
        };
        void refreshPermissions();
        const subscription = AppState.addEventListener('change', state => {
            if (state === 'active') void refreshPermissions();
        });
        return () => {
            isActive = false;
            mountedRef.current = false;
            permissionRevisionRef.current += 1;
            subscription.remove();
        };
    }, []);

    const fireTapHaptic = () => {
        noThrow(Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light));
    };

    const radiusDebounceRef = useRef(null);
    const radiusFromRef = useRef(null);
    useEffect(() => () => clearTimeout(radiusDebounceRef.current), []);

    const handlePriceAlertsChange = async enabled => {
        firstSessionTracker.markSettings();
        if (!enabled) {
            await updatePreference('priceAlertsEnabled', false);
            await clearPriceWatch();
            void trackInstallationEvent('price_alerts_changed', {
                enabled: false,
                surface: 'settings',
                openedSystemSettings: false,
            });
            return;
        }
        let permission = await Notifications.getPermissionsAsync();
        if (permission.ios?.status !== Notifications.IosAuthorizationStatus.AUTHORIZED && permission.canAskAgain) {
            permission = await Notifications.requestPermissionsAsync({ios: {allowAlert:true, allowSound:true, allowBadge:false}});
        }
        const authorized = permission.ios?.status === Notifications.IosAuthorizationStatus.AUTHORIZED;
        if (authorized) {
            await updatePreference('priceAlertsEnabled', true);
            void trackInstallationEvent('price_alerts_changed', {
                enabled: true,
                surface: 'settings',
                osPermissionStatus: permission.ios?.status ?? 0,
                openedSystemSettings: false,
            });
        } else {
            Alert.alert(t("Nearby price drops"), t("Allow notifications in Settings to hear about lower prices."),
                [
                    {
                        text:t("Cancel"),
                        style:'cancel',
                        onPress: () => {
                            void trackInstallationEvent('price_alerts_changed', {
                                enabled: false,
                                surface: 'settings',
                                osPermissionStatus: permission.ios?.status ?? 0,
                                openedSystemSettings: false,
                            });
                        },
                    },
                    {
                        text:t("Open Settings"),
                        onPress: () => {
                            void trackInstallationEvent('price_alerts_changed', {
                                enabled: false,
                                surface: 'settings',
                                osPermissionStatus: permission.ios?.status ?? 0,
                                openedSystemSettings: true,
                            });
                            Linking.openSettings();
                        },
                    },
                ]);
        }
    };

    const handleRadiusChange = (nextValue) => {
        const numeric = Number(nextValue);
        if (radiusFromRef.current === null) radiusFromRef.current = preferences.searchRadiusMiles;
        clearTimeout(radiusDebounceRef.current);
        radiusDebounceRef.current = setTimeout(() => {
            const fromRadius = radiusFromRef.current;
            radiusFromRef.current = null;
            firstSessionTracker.markSettings();
            void trackInstallationEvent('ui_action', {
                action: 'handleRadiusChange',
                surface: 'settings',
                fromRadius,
                radiusMiles: numeric,
                status: numeric,
            });
        }, 600);
        noThrow(Haptics.selectionAsync());
        updatePreference('searchRadiusMiles', numeric);
    };

    const handleThemeModeChange = (nextValue) => {
        firstSessionTracker.markSettings();
        void trackInstallationEvent('ui_action', { action: 'handleThemeModeChange', surface: 'settings', status: nextValue });
        fireTapHaptic();
        setThemeMode(nextValue);
    };

    const handleMapStyleChange = (next) => {
        firstSessionTracker.markSettings();
        void trackInstallationEvent('ui_action', {
            action: 'handleMapStyleChange',
            surface: 'settings',
            status: next,
        });
        fireTapHaptic();
        updatePreference('mapStyle', next);
    };

    const handleNavigationAppChange = (nextValue) => {
        firstSessionTracker.markSettings();
        void trackInstallationEvent('ui_action', { action: 'handleNavigationAppChange', surface: 'settings', status: nextValue });
        fireTapHaptic();
        updatePreference('navigationApp', nextValue);
    };

    const handleFuelReset = async () => {
        const bounce = checkRefreshAfterGoBounce();
        if (bounce) {
            void trackInstallationEvent('go_return_bounce', bounce);
            void reviewPromptController.recordGoBounce();
        }
        void reviewPromptController.recordVeto('manual_refresh');
        void trackInstallationEvent('ui_action', {
            action: 'handleFuelReset',
            surface: 'settings',
            confirmed: true,
        });
        if (resettingFuelRef.current) return;
        resettingFuelRef.current = true;
        try {
            await clearFuelPriceCache();
            clearTrendDataCache();
            setFuelDebugState(null);
            requestFuelReset();
            if (mountedRef.current) Alert.alert(t("Refresh Requested"), t("The map will check for the latest gas prices."));
        } catch (error) {
            if (mountedRef.current) Alert.alert(t("Refresh Failed"), t("We couldn’t refresh gas prices. Please try again."));
        } finally {
            resettingFuelRef.current = false;
        }
    };

    const handleConfirmFuelReset = () => {
        void trackInstallationEvent('ui_action', { action: 'handleConfirmFuelReset', surface: 'settings' });
        fireTapHaptic();
        Alert.alert(
            t("Refresh Gas Prices"),
            t("Check for the latest prices near you?"),
            [
                {
                    text: t("Cancel"),
                    style: 'cancel',
                    onPress: () => {
                        void trackInstallationEvent('ui_action', {
                            action: 'handleConfirmFuelReset',
                            surface: 'settings',
                            confirmed: false,
                        });
                    },
                },
                {
                    text: t("Refresh"),
                    style: 'destructive',
                    onPress: () => {
                        noThrow(Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium));
                        handleFuelReset();
                    },
                },
            ]
        );
    };

    const handleResetOnboarding = () => {
        void trackInstallationEvent('ui_action', { action: 'handleResetOnboarding', surface: 'settings' });
        fireTapHaptic();
        Alert.alert(
            t("Show Setup Again"),
            t("Go through setup again? Your current preferences will be kept unless you change them."),
            [
                {
                    text: t("Cancel"),
                    style: 'cancel',
                    onPress: () => {
                        void trackInstallationEvent('ui_action', {
                            action: 'handleResetOnboarding',
                            surface: 'settings',
                            confirmed: false,
                        });
                    },
                },
                {
                    text: t("Continue"),
                    style: 'destructive',
                    onPress: () => {
                        void trackInstallationEvent('ui_action', {
                            action: 'handleResetOnboarding',
                            surface: 'settings',
                            confirmed: true,
                        });
                        noThrow(Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium));
                        resetOnboarding();
                    },
                },
            ]
        );
    };

    const handleReviewTrackingPermissions = async () => {
        void trackInstallationEvent('ui_action', { action: 'handleReviewTrackingPermissions', surface: 'settings' });
        if (reviewingPermissionsRef.current) return;
        reviewingPermissionsRef.current = true;
        const revision = ++permissionRevisionRef.current;
        fireTapHaptic();

        try {
            const nextPermissionState = await enablePredictiveTrackingAsync();
            if (!mountedRef.current || revision !== permissionRevisionRef.current) return;
            setTrackingPermissionState(nextPermissionState);

            if (nextPermissionState.isReady) {
                Alert.alert(
                    'Predictive Tracking Enabled',
                    'Fuel Up can now look for fuel stops while you drive.'
                );
                return;
            }

            Alert.alert(
                'Finish Tracking Setup',
                nextPermissionState.servicesEnabled
                    ? 'Fuel Up still needs Always Allow, Precise Location, and Motion & Fitness access in iPhone Settings to fully enable predictive fueling.'
                    : 'Turn on Location Services in iPhone Settings first, then come back and enable Always Allow, Precise Location, and Motion & Fitness.',
                [
                    { text: t("Not Now"), style: 'cancel' },
                    {
                        text: t("Open Settings"),
                        onPress: () => {
                            noThrow(openPredictiveTrackingSettingsAsync());
                        },
                    },
                ]
            );
        } catch (error) {
            if (!mountedRef.current || revision !== permissionRevisionRef.current) return;
            Alert.alert(
                'Unable To Review Permissions',
                'We couldn’t open tracking settings. Please try again.'
            );
        } finally {
            reviewingPermissionsRef.current = false;
        }
    };

    const trackingReady = Boolean(trackingPermissionState?.isReady);
    const trackingFooterCopy = trackingReady
        ? 'Find fuel stops along your drive.'
        : 'Allow location and motion access to find fuel stops along your drive.';

    return (
        <View style={styles.container}>
            <View style={[styles.baseBackground, { backgroundColor: themeColors.background }]} />
            <View style={styles.foregroundLayer}>
                <View
                    style={[
                        styles.formSlot,
                        {
                            paddingTop: topCanopyHeight,
                        },
                    ]}
                >
                    <NativeSettingsForm
                        isDark={isDark}
                        bottomContentInset={insets.bottom + 16}
                        searchRadiusMiles={preferences.searchRadiusMiles}
                        preferredOctane={preferences.preferredOctane}
                        onRadiusChange={handleRadiusChange}
                        priceAlertsEnabled={preferences.priceAlertsEnabled}
                        onPriceAlertsChange={enabled=>noThrow(handlePriceAlertsChange(enabled))}
                        onEditFuel={() => router.push('/fuel-preferences')}
                        requiresE85={preferences.requiresE85}
                        fuelMemberships={preferences.fuelMemberships}
                        preferredBrands={preferences.preferredBrands}
                        onEditPreferredBrands={() => router.push('/station-brands')}
                        navigationApp={preferences.navigationApp}
                        onNavigationAppChange={handleNavigationAppChange}
                        themeMode={themeMode}
                        onThemeModeChange={handleThemeModeChange}
                        mapStyle={preferences.mapStyle}
                        onMapStyleChange={handleMapStyleChange}
                        trackingReady={trackingReady}
                        onReviewTracking={handleReviewTrackingPermissions}
                        onDrivingResearch={() => {
                            void trackInstallationEvent('ui_action', { action: 'driving_research_opened', surface: 'settings' });
                            router.push('/driving-research');
                        }}
                        onResetFuelCache={handleConfirmFuelReset}
                        onResetOnboarding={handleResetOnboarding}
                        trackingFooterCopy={trackingFooterCopy}
                    />
                </View>

                <TopCanopy edgeColor={canopyEdgeLine} height={topCanopyHeight} isDark={isDark} topInset={insets.top} />
                <View style={[styles.header, { paddingTop: insets.top }]}>
                    <FuelUpHeaderLogo isDark={isDark} />
                </View>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        position: 'relative',
    },
    baseBackground: {
        ...StyleSheet.absoluteFillObject,
        zIndex: 0,
    },
    foregroundLayer: {
        flex: 1,
        zIndex: 1,
    },
    formSlot: {
        flex: 1,
    },
    header: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        alignItems: 'center',
        paddingTop: 16,
        paddingBottom: 10,
        zIndex: 10,
    },
});
