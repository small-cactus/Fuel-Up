#include <metal_stdlib>
#include <SwiftUI/SwiftUI_Metal.h>
using namespace metal;

// An outward refraction wave on a snapshot of the actual rendered Home map.
// Shares the blur's eased radius; the crest sits just inside its clear front.
[[ stitchable ]] half4 fuelUpMapBubble(float2 position, SwiftUI::Layer layer,
                                      float2 size, float progress) {
    if (progress <= 0.0 || progress >= 1.0) return layer.sample(position);
    float2 delta = position - size * 0.5;
    float distance = length(delta);
    float radius = max(length(size * 0.5), 1.0);
    float front = 1.0 - pow(1.0 - progress, 3.0);
    // Spread the same gentle displacement over a wider, softer wave.
    float crest = exp(-pow((distance / radius - front + 0.07) / 0.28, 2.0));
    float outwardDamping = 1.0 - 0.65 * smoothstep(0.15, 1.0, distance / radius);
    float displacement = 12.0 * sin(M_PI_F * progress) * crest
                       * (1.0 - exp(-distance / 70.0)) * outwardDamping;
    float2 samplePosition = position - delta / max(distance, 0.001) * displacement;
    return layer.sample(clamp(samplePosition, float2(0.5), max(size - 0.5, float2(0.5))));
}

// One bounded sampling pass over the splash only. The real map stays untouched.
[[ stitchable ]] half4 fuelUpLaunchBubble(float2 position, SwiftUI::Layer layer,
                                         float2 size, float progress) {
    if (progress <= 0.0) return layer.sample(position);
    if (progress >= 1.0) return half4(0.0);
    float2 center = size * 0.5;
    float2 delta = position - center;
    float distance = length(delta);
    float radius = max(length(center), 1.0);
    float d = distance / radius;
    float2 direction = delta / max(distance, 0.001);

    // Calm, continuous onset (zero explosive jump at progress = 0) so the splash
    // breathes open effortlessly ahead of the live progressive backdrop blur.
    float swell = sin(M_PI_F * smoothstep(0.0, 0.75, progress));
    float sCurve = progress * progress * (3.0 - 2.0 * progress);
    float softOut = 1.0 - pow(1.0 - progress, 2.4);
    float easedFront = 0.55 * sCurve + 0.45 * softOut;
    float front = mix(-0.10, 1.36, easedFront);
    float rim = exp(-pow((d - front) / 0.19, 2.0));
    float displacement = 10.0 * swell * exp(-d * d * 2.6)
                       + 5.5 * rim * sin(M_PI_F * progress);
    displacement *= 1.0 - exp(-distance / 100.0);
    float2 samplePosition = position - direction * displacement;
    float blur = (1.5 * swell + 5.5 * rim) * smoothstep(0.0, 0.28, progress);
    // Sampling is clamped at the artwork edge to avoid transparent fringes.
    float2 lo = float2(0.5);
    float2 hi = max(size - 0.5, lo);
    half4 color = layer.sample(clamp(samplePosition, lo, hi)) * 0.25h;
    for (int i = 0; i < 8; i++) {
        float angle = float(i) * M_PI_F * 0.25;
        float2 offset = float2(cos(angle), sin(angle)) * blur;
        color += layer.sample(clamp(samplePosition + offset, lo, hi)) * 0.09375h;
    }
    float opacity = smoothstep(front - 0.22, front + 0.10, d);
    return color * half(opacity);
}
