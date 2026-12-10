import React, { useId } from 'react';
import { Platform } from 'react-native';
import { requireNativeModule } from 'expo';
import { requireNativeViewManager } from 'expo-modules-core';
import { Form, Section } from '@expo/ui/swift-ui';
import { createModifier } from '@expo/ui/swift-ui/modifiers';

// Loading the module registers the native modifiers before the form mounts.
const supportsNativeGlass = Platform.OS === 'ios';
if (supportsNativeGlass) requireNativeModule('FuelUpGlass');

export const NativeLinearGradient = supportsNativeGlass
    ? requireNativeViewManager('FuelUpGlass', 'NativeLinearGradientView')
    : null;

export function GlassForm({ modifiers = [], topContentInset = 0, bottomContentInset = 0, ...props }) {
    return (
        <Form
            {...props}
            modifiers={supportsNativeGlass ? [...modifiers, createModifier('fuelGlassForm', { topContentInset, bottomContentInset })] : modifiers}
        />
    );
}

export function GlassSection({ modifiers = [], ...props }) {
    const id = useId();
    return <Section {...props} modifiers={supportsNativeGlass ? [...modifiers, createModifier('fuelGlassSection', { id })] : modifiers} />;
}
