import { trackInstallationEvent } from '../lib/installationTelemetry';
import { defaultSearchRadiusForFuel } from '../lib/fuelSearchState';
import { firstSessionTracker } from '../lib/productTelemetry';
import React, { useRef, useState, useSyncExternalStore } from 'react';
import { useAppState } from '../AppStateContext';
import { buildResolvedFuelSearchContext } from '../lib/fuelSearchState';
import { persistLastDeviceLocationRegion } from '../lib/deviceLocationCache';
import { onboardingHandoff } from '../lib/onboardingHandoff';
import { finishLaunch } from '../lib/launchReadiness';
import { Platform } from 'react-native';
import { usePreferences } from '../PreferencesContext';
import { useTheme } from '../ThemeContext';

// The iOS app requires iOS 26+. Only other platforms use the React flow.
const NativeOnboarding = Platform.OS === 'ios'
    ? require('./onboarding/NativeOnboarding').default : null;
const LegacyOnboarding = Platform.OS !== 'ios' ? require('./OnboardingScreen.legacy').default : null;

export default function OnboardingScreen() {
    const { preferences, updatePreferences, completeOnboarding } = usePreferences();
    const { isDark } = useTheme();
    const { setResolvedFuelSearchContext } = useAppState();
    const phase = useSyncExternalStore(onboardingHandoff.subscribe, onboardingHandoff.getSnapshot, onboardingHandoff.getSnapshot);
    const saving = useRef(false);
    const [saveError, setSaveError] = useState(null);
    const save = async (choices, coordinate) => {
        if (saving.current) return;
        saving.current = true;
        setSaveError(null);
        try {
            if (!coordinate) throw new Error('Your location is unavailable. Please try again.');
            const { defaultRadiusMiles: rawDefaultRadius, didAdjustRadius: rawDidAdjust, ...persistedChoices } = choices || {};
            await updatePreferences(persistedChoices, { requirePersistence: true });
            await persistLastDeviceLocationRegion({ ...coordinate, latitudeDelta: 0.06, longitudeDelta: 0.06 }, null, { requirePersistence: true });
            setResolvedFuelSearchContext(buildResolvedFuelSearchContext({ origin: coordinate, locationSource: 'device',
                ...preferences, ...persistedChoices, fuelGrade: persistedChoices.preferredOctane, radiusMiles: persistedChoices.searchRadiusMiles }));
            const ready = onboardingHandoff.prepare();
            await ready;
            await completeOnboarding(persistedChoices);
            const defaultRadius = Number(rawDefaultRadius) || defaultSearchRadiusForFuel(persistedChoices);
            const finalRadius = Number(persistedChoices.searchRadiusMiles || defaultRadius);
            const didAdjustRadius = typeof rawDidAdjust === 'boolean'
                ? rawDidAdjust
                : finalRadius !== defaultRadius;
            void trackInstallationEvent('onboarding_complete', {
                screen: 'onboarding',
                fuelGrade: String(persistedChoices.preferredOctane || 'regular'),
                requiresE85: Boolean(persistedChoices.requiresE85),
                defaultRadiusMiles: defaultRadius,
                finalRadiusMiles: finalRadius,
                didAdjustRadius,
                alertsAccepted: Boolean(persistedChoices.priceAlertsEnabled),
                selectedBrandCount: Array.isArray(persistedChoices.preferredBrands) ? persistedChoices.preferredBrands.length : 0,
                membershipCount: Array.isArray(persistedChoices.fuelMemberships) ? persistedChoices.fuelMemberships.length : 0,
            });
            firstSessionTracker.start();
            onboardingHandoff.reveal();
        } catch (error) {
            void trackInstallationEvent('onboarding_error', { errorCode: 'save_or_map_handoff_failed', screen: 'onboarding' });
            onboardingHandoff.finish();
            saving.current = false;
            setSaveError(error.message || 'Could not save. Please try again.');
        }
    };
    return NativeOnboarding
        ? <NativeOnboarding preferences={preferences} isDark={isDark} visible onMapReady={finishLaunch} onComplete={save} revealing={phase === 'revealing'} saveError={saveError} onExitComplete={() => onboardingHandoff.finish()} />
        : <LegacyOnboarding />;
}
