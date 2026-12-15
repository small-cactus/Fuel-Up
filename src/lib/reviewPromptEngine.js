import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { getRemoteConfig } from './remoteConfig';
import { flushTelemetry, trackInstallationEvent } from './installationTelemetry';

const STORAGE_KEY = '@fuelup_review_state_v1';
const CURRENT_SCHEMA_VERSION = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

function localDayKey(nowMs) {
    const d = new Date(nowMs);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

export function createDefaultReviewState(nowMs = Date.now()) {
    return {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        firstSeenAtMs: nowMs,
        activeDays: [],
        completedGoTrips: 0,
        lastCompletedGoAtMs: 0,
        pendingGoAtMs: 0,
        pendingGoRank: 0,
        openedValidPriceAlert: false,
        lastValidAlertAtMs: 0,
        completedCorridorSession: false,
        lastCorridorAtMs: 0,
        trendsViewed: false,
        priceAlertsEnabled: false,
        hasCustomizedPreferences: false,
        // Hard veto timestamps
        lastCrashAtMs: 0,
        lastBounceAtMs: 0,
        lastErrorAtMs: 0,
        lastEmptyAtMs: 0,
        lastManualRefreshAtMs: 0,
        // Prompt history
        promptTimestampsMs: [],
        promptedVersions: [],
    };
}

export function normalizeReviewConfig(raw = {}) {
    const base = getRemoteConfig()?.reviewPrompt || {};
    const cfg = { ...base, ...(raw && typeof raw === 'object' ? raw : {}) };
    return {
        configVersion: Number(cfg.configVersion || 1),
        enabled: cfg.enabled !== false,
        minScore: Number.isFinite(Number(cfg.minScore)) ? Number(cfg.minScore) : 70,
        minDistinctDays: Number.isFinite(Number(cfg.minDistinctDays)) ? Number(cfg.minDistinctDays) : 2,
        minDistinctDaysHabit: Number.isFinite(Number(cfg.minDistinctDaysHabit)) ? Number(cfg.minDistinctDaysHabit) : 3,
        minHoursSinceInstall: Number.isFinite(Number(cfg.minHoursSinceInstall)) ? Number(cfg.minHoursSinceInstall) : 24,
        minGoAwayMinutes: Number.isFinite(Number(cfg.minGoAwayMinutes)) ? Number(cfg.minGoAwayMinutes) : 12,
        minHoursAfterGoForReturn: Number.isFinite(Number(cfg.minHoursAfterGoForReturn)) ? Number(cfg.minHoursAfterGoForReturn) : 0.5,
        minMinutesAfterCorridor: Number.isFinite(Number(cfg.minMinutesAfterCorridor)) ? Number(cfg.minMinutesAfterCorridor) : 30,
        cooldownDaysFirst: Number.isFinite(Number(cfg.cooldownDaysFirst)) ? Number(cfg.cooldownDaysFirst) : 45,
        cooldownDaysSecond: Number.isFinite(Number(cfg.cooldownDaysSecond)) ? Number(cfg.cooldownDaysSecond) : 90,
        maxPromptsPerYear: Number.isFinite(Number(cfg.maxPromptsPerYear)) ? Number(cfg.maxPromptsPerYear) : 3,
        onePromptPerVersion: cfg.onePromptPerVersion !== false,
        crashVetoDays: Number.isFinite(Number(cfg.crashVetoDays)) ? Number(cfg.crashVetoDays) : 14,
        bounceVetoDays: Number.isFinite(Number(cfg.bounceVetoDays)) ? Number(cfg.bounceVetoDays) : 14,
        errorVetoDays: Number.isFinite(Number(cfg.errorVetoDays)) ? Number(cfg.errorVetoDays) : 7,
        emptyVetoDays: Number.isFinite(Number(cfg.emptyVetoDays)) ? Number(cfg.emptyVetoDays) : 7,
        manualRefreshVetoDays: Number.isFinite(Number(cfg.manualRefreshVetoDays)) ? Number(cfg.manualRefreshVetoDays) : 7,
        maxLoadMs: Number.isFinite(Number(cfg.maxLoadMs)) ? Number(cfg.maxLoadMs) : 2500,
        idealLoadMs: Number.isFinite(Number(cfg.idealLoadMs)) ? Number(cfg.idealLoadMs) : 1500,
        minStations: Number.isFinite(Number(cfg.minStations)) ? Number(cfg.minStations) : 4,
        minStationsHabit: Number.isFinite(Number(cfg.minStationsHabit)) ? Number(cfg.minStationsHabit) : 6,
        minSpreadCents: Number.isFinite(Number(cfg.minSpreadCents)) ? Number(cfg.minSpreadCents) : 25,
        maxDrivingSpeedMph: Number.isFinite(Number(cfg.maxDrivingSpeedMph)) ? Number(cfg.maxDrivingSpeedMph) : 10,
        settleDelayMs: Number.isFinite(Number(cfg.settleDelayMs)) ? Number(cfg.settleDelayMs) : 3500,
        alertDwellMinMs: Number.isFinite(Number(cfg.alertDwellMinMs)) ? Number(cfg.alertDwellMinMs) : 8000,
        weights: {
            completedGoTrip: 45,
            priceAlertOpened: 35,
            highwayCorridor: 25,
            distinctDay: 15,
            distinctDayCap: 45,
            priceAlertsEnabled: 15,
            trendsViewed: 10,
            customizedPreferences: 10,
            ...(cfg.weights && typeof cfg.weights === 'object' ? cfg.weights : {}),
        },
        tiersEnabled: {
            postGoReturn: true,
            priceAlertValue: true,
            highSpreadHabit: true,
            postCorridorReturn: true,
            ...(cfg.tiersEnabled && typeof cfg.tiersEnabled === 'object' ? cfg.tiersEnabled : {}),
        },
    };
}

export function computePriceSpreadCents(stations = []) {
    const prices = (Array.isArray(stations) ? stations : [])
        .map((s) => Number(s?.price))
        .filter((p) => Number.isFinite(p) && p > 0 && p < 20)
        .sort((a, b) => a - b);
    if (prices.length < 3) return 0;
    const cheapest = prices[0];
    // Compare cheapest against the 75th percentile (resilient to 1-station outliers while capturing real savings).
    const p75Idx = Math.min(prices.length - 1, Math.floor((prices.length - 1) * 0.75));
    return Math.max(0, Math.round((prices[p75Idx] - cheapest) * 100));
}

export function computeSatisfactionScore(state, rawConfig = {}) {
    const cfg = normalizeReviewConfig(rawConfig);
    const w = cfg.weights;
    let score = 0;
    const distinctDays = Array.isArray(state.activeDays) ? state.activeDays.length : 0;
    score += Math.min(w.distinctDayCap, distinctDays * w.distinctDay);
    if (state.completedGoTrips > 0) score += w.completedGoTrip;
    if (state.openedValidPriceAlert) score += w.priceAlertOpened;
    if (state.completedCorridorSession) score += w.highwayCorridor;
    if (state.priceAlertsEnabled) score += w.priceAlertsEnabled;
    if (state.trendsViewed) score += w.trendsViewed;
    if (state.hasCustomizedPreferences) score += w.customizedPreferences;
    return Math.round(score);
}

export function selectCandidateTriggerTier(state, rawConfig = {}, context = {}) {
    const cfg = normalizeReviewConfig(rawConfig);
    const now = Number(context.now ?? Date.now());
    const distinctDays = Array.isArray(state.activeDays) ? state.activeDays.length : 0;
    const stationCount = Number(context.stationCount ?? 0);
    const spreadCents = Number(context.priceSpreadCents ?? 0);
    const loadMs = Number(context.loadMs ?? 0);

    // Tier 1: Returned cleanly after a confirmed non-bounced Station Go trip
    if (
        cfg.tiersEnabled.postGoReturn &&
        state.completedGoTrips > 0 &&
        state.lastCompletedGoAtMs > 0 &&
        now - state.lastCompletedGoAtMs >= cfg.minHoursAfterGoForReturn * HOUR_MS
    ) {
        return 'post_go_return';
    }

    // Tier 2: Opened a valid price-drop alert and returned / settled cleanly
    if (
        cfg.tiersEnabled.priceAlertValue &&
        state.openedValidPriceAlert &&
        state.lastValidAlertAtMs > 0 &&
        now - state.lastValidAlertAtMs >= cfg.alertDwellMinMs
    ) {
        return 'price_alert_value';
    }

    // Tier 4: Returned stationary after a clean Highway Corridor session
    if (
        cfg.tiersEnabled.postCorridorReturn &&
        state.completedCorridorSession &&
        state.lastCorridorAtMs > 0 &&
        now - state.lastCorridorAtMs >= cfg.minMinutesAfterCorridor * MINUTE_MS
    ) {
        return 'post_corridor_return';
    }

    // Tier 3: Retained multi-day habit user seeing a strong real price spread on a fast load
    if (
        cfg.tiersEnabled.highSpreadHabit &&
        distinctDays >= cfg.minDistinctDaysHabit &&
        stationCount >= cfg.minStationsHabit &&
        spreadCents >= cfg.minSpreadCents &&
        (loadMs <= 0 || loadMs <= cfg.idealLoadMs)
    ) {
        return 'high_spread_habit';
    }

    return null;
}

export function evaluateReviewPromptEligibility(state, rawConfig = {}, context = {}) {
    const cfg = normalizeReviewConfig(rawConfig);
    const now = Number(context.now ?? Date.now());
    const distinctDays = Array.isArray(state.activeDays) ? state.activeDays.length : 0;
    const score = computeSatisfactionScore(state, cfg);
    const triggerTier = selectCandidateTriggerTier(state, cfg, context);
    const hoursSinceInstall = Math.max(0, (now - (state.firstSeenAtMs || now)) / HOUR_MS);
    const vetoReasons = [];

    if (!cfg.enabled) vetoReasons.push('remote_disabled');
    if (context.onboardingComplete === false) vetoReasons.push('onboarding_incomplete');
    if (context.locationGranted === false) vetoReasons.push('location_denied');
    if (context.networkHealthy === false) vetoReasons.push('network_unhealthy');
    if (context.isIdleOnHome === false) vetoReasons.push('not_idle_on_home');
    if (context.highwayActive === true) vetoReasons.push('highway_active');
    if (Number.isFinite(Number(context.speedMph)) && Number(context.speedMph) > cfg.maxDrivingSpeedMph) {
        vetoReasons.push('driving_speed');
    }

    const stationCount = Number(context.stationCount ?? 0);
    if (stationCount < cfg.minStations) vetoReasons.push('low_station_count');

    const loadMs = Number(context.loadMs ?? 0);
    if (loadMs > cfg.maxLoadMs) vetoReasons.push('slow_load');

    if (state.lastCrashAtMs > 0 && now - state.lastCrashAtMs < cfg.crashVetoDays * DAY_MS) {
        vetoReasons.push('recent_crash');
    }
    if (state.lastBounceAtMs > 0 && now - state.lastBounceAtMs < cfg.bounceVetoDays * DAY_MS) {
        vetoReasons.push('recent_go_bounce');
    }
    if (state.lastErrorAtMs > 0 && now - state.lastErrorAtMs < cfg.errorVetoDays * DAY_MS) {
        vetoReasons.push('recent_error');
    }
    if (state.lastEmptyAtMs > 0 && now - state.lastEmptyAtMs < cfg.emptyVetoDays * DAY_MS) {
        vetoReasons.push('recent_empty_search');
    }
    if (state.lastManualRefreshAtMs > 0 && now - state.lastManualRefreshAtMs < cfg.manualRefreshVetoDays * DAY_MS) {
        vetoReasons.push('recent_manual_refresh');
    }

    // Cadence & OS 3-per-365-day budget protection
    const recentYearPrompts = (Array.isArray(state.promptTimestampsMs) ? state.promptTimestampsMs : []).filter(
        (ts) => now - ts < 365 * DAY_MS
    );
    if (recentYearPrompts.length >= cfg.maxPromptsPerYear) {
        vetoReasons.push('annual_cap_reached');
    }

    const lastPromptMs = recentYearPrompts.length > 0 ? Math.max(...recentYearPrompts) : 0;
    if (lastPromptMs > 0) {
        const requiredCooldownDays = recentYearPrompts.length >= 2 ? cfg.cooldownDaysSecond : cfg.cooldownDaysFirst;
        if (now - lastPromptMs < requiredCooldownDays * DAY_MS) {
            vetoReasons.push('cooldown_active');
        }
    }

    const appVersion = String(context.appVersion || '');
    if (cfg.onePromptPerVersion && appVersion && Array.isArray(state.promptedVersions) && state.promptedVersions.includes(appVersion)) {
        vetoReasons.push('already_prompted_version');
    }

    const bypassInstallHoursForGo = triggerTier === 'post_go_return' && state.completedGoTrips > 0;
    if (!bypassInstallHoursForGo && hoursSinceInstall < cfg.minHoursSinceInstall) {
        vetoReasons.push('too_soon_after_install');
    }

    const requiredDays = triggerTier === 'post_go_return' ? 1 : cfg.minDistinctDays;
    if (distinctDays < requiredDays) {
        vetoReasons.push('insufficient_days');
    }

    const meetsScore = score >= cfg.minScore;
    const eligible = meetsScore && Boolean(triggerTier) && vetoReasons.length === 0;

    return {
        eligible,
        score,
        meetsScore,
        triggerTier,
        vetoReasons,
        distinctDays,
        hoursSinceInstall: Math.round(hoursSinceInstall * 10) / 10,
        attemptNumber: recentYearPrompts.length + 1,
        configVersion: cfg.configVersion,
    };
}

let cachedNativeModule;
function getNativeReviewModule() {
    if (cachedNativeModule !== undefined) return cachedNativeModule;
    if (Platform.OS !== 'ios') {
        cachedNativeModule = null;
        return null;
    }
    try {
        const mod = require('../../modules/fuel-up-map-kit-routing');
        cachedNativeModule = mod?.default || mod || null;
    } catch {
        cachedNativeModule = null;
    }
    return cachedNativeModule;
}

export function migrateReviewState(parsed, nowMs = Date.now()) {
    const base = createDefaultReviewState(nowMs);
    if (!parsed || typeof parsed !== 'object') {
        return { state: base, migrated: false };
    }
    const merged = { ...base, ...parsed };
    const prevVersion = Number(parsed.schemaVersion || 1);
    if (prevVersion < CURRENT_SCHEMA_VERSION) {
        // v1 -> v2: clear stale false-positive crash vetoes caused by background launches / app-switcher kills
        merged.lastCrashAtMs = 0;
        merged.schemaVersion = CURRENT_SCHEMA_VERSION;
        return { state: merged, migrated: true };
    }
    merged.schemaVersion = CURRENT_SCHEMA_VERSION;
    return { state: merged, migrated: false };
}

class ReviewPromptController {
    constructor() {
        this.state = null;
        this.loadPromise = null;
        this.vetoLoggedSignatures = new Set();
        this.promptedThisSession = false;
    }

    async ensureLoaded(nowMs = Date.now()) {
        if (this.state) return this.state;
        if (this.loadPromise) return this.loadPromise;
        this.loadPromise = (async () => {
            try {
                const raw = await AsyncStorage.getItem(STORAGE_KEY);
                const parsed = raw ? JSON.parse(raw) : null;
                const { state, migrated } = migrateReviewState(parsed, nowMs);
                this.state = state;
                if (migrated) {
                    await this.persist();
                }
            } catch {
                this.state = createDefaultReviewState(nowMs);
            }
            return this.state;
        })();
        return this.loadPromise;
    }

    async persist() {
        if (!this.state) return;
        try {
            await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
        } catch {
            /* Non-fatal local storage write failure. */
        }
    }

    emitSignal(signalType, prevScore, nextScore, extra = {}) {
        const cfg = normalizeReviewConfig();
        void trackInstallationEvent('review_prompt_signal', {
            signalType,
            reviewScore: nextScore,
            scoreDelta: nextScore - prevScore,
            distinctDays: this.state?.activeDays?.length || 0,
            configVersion: cfg.configVersion,
            ...extra,
        });
    }

    async recordSessionOpen({ now = Date.now(), previousSessionUnclean = false } = {}) {
        const state = await this.ensureLoaded(now);
        const cfg = normalizeReviewConfig();
        const prevScore = computeSatisfactionScore(state, cfg);
        let changed = false;

        const day = localDayKey(now);
        if (!state.activeDays.includes(day)) {
            state.activeDays = [...state.activeDays, day].slice(-60);
            changed = true;
        }

        if (previousSessionUnclean) {
            state.lastCrashAtMs = now;
            state.pendingGoAtMs = 0;
            changed = true;
            this.emitSignal('veto_crash', prevScore, computeSatisfactionScore(state, cfg));
        } else if (state.pendingGoAtMs > 0) {
            const awayMs = now - state.pendingGoAtMs;
            if (awayMs >= cfg.minGoAwayMinutes * MINUTE_MS && awayMs <= 14 * DAY_MS) {
                state.completedGoTrips += 1;
                state.lastCompletedGoAtMs = state.pendingGoAtMs;
                state.pendingGoAtMs = 0;
                changed = true;
                this.emitSignal('completed_go_trip', prevScore, computeSatisfactionScore(state, cfg), {
                    displayedRank: state.pendingGoRank || undefined,
                });
            } else if (awayMs > 14 * DAY_MS) {
                state.pendingGoAtMs = 0;
                changed = true;
            }
        }

        if (changed) {
            const nextScore = computeSatisfactionScore(state, cfg);
            if (nextScore !== prevScore && !previousSessionUnclean) {
                this.emitSignal('distinct_day', prevScore, nextScore);
            }
            await this.persist();
        }
        return state;
    }

    async recordStationGo({ rank = 1, now = Date.now() } = {}) {
        const state = await this.ensureLoaded(now);
        state.pendingGoAtMs = now;
        state.pendingGoRank = Number(rank) || 1;
        await this.persist();
    }

    async recordGoBounce({ now = Date.now() } = {}) {
        const state = await this.ensureLoaded(now);
        const cfg = normalizeReviewConfig();
        const score = computeSatisfactionScore(state, cfg);
        state.pendingGoAtMs = 0;
        state.lastBounceAtMs = now;
        await this.persist();
        this.emitSignal('veto_go_bounce', score, score);
    }

    async recordPriceAlertOpened({ stationStillAvailable = false, displayedRank = 99, now = Date.now() } = {}) {
        if (!stationStillAvailable || displayedRank > 3) return;
        const state = await this.ensureLoaded(now);
        const cfg = normalizeReviewConfig();
        const prevScore = computeSatisfactionScore(state, cfg);
        state.openedValidPriceAlert = true;
        state.lastValidAlertAtMs = now;
        await this.persist();
        this.emitSignal('price_alert_value', prevScore, computeSatisfactionScore(state, cfg), { displayedRank });
    }

    async recordHighwayCorridor({ stationCount = 0, now = Date.now() } = {}) {
        if (stationCount < 3) return;
        const state = await this.ensureLoaded(now);
        const cfg = normalizeReviewConfig();
        const prevScore = computeSatisfactionScore(state, cfg);
        const wasCompleted = state.completedCorridorSession;
        state.completedCorridorSession = true;
        state.lastCorridorAtMs = now;
        await this.persist();
        if (!wasCompleted) {
            this.emitSignal('highway_corridor', prevScore, computeSatisfactionScore(state, cfg), { stationCount });
        }
    }

    async recordTrendsViewed({ now = Date.now() } = {}) {
        const state = await this.ensureLoaded(now);
        if (state.trendsViewed) return;
        const cfg = normalizeReviewConfig();
        const prevScore = computeSatisfactionScore(state, cfg);
        state.trendsViewed = true;
        await this.persist();
        this.emitSignal('trends_viewed', prevScore, computeSatisfactionScore(state, cfg));
    }

    async recordPreferencesSnapshot(preferences = {}, { now = Date.now() } = {}) {
        const state = await this.ensureLoaded(now);
        const cfg = normalizeReviewConfig();
        const prevScore = computeSatisfactionScore(state, cfg);
        const alertsOn = Boolean(preferences.priceAlertsEnabled);
        const customized = Boolean(
            (preferences.preferredOctane && preferences.preferredOctane !== 'regular') ||
            preferences.requiresE85 ||
            (Array.isArray(preferences.fuelMemberships) && preferences.fuelMemberships.length > 0) ||
            (Array.isArray(preferences.preferredBrands) && preferences.preferredBrands.length > 0) ||
            preferences.satelliteView
        );
        if (state.priceAlertsEnabled === alertsOn && state.hasCustomizedPreferences === customized) return;
        state.priceAlertsEnabled = alertsOn;
        state.hasCustomizedPreferences = state.hasCustomizedPreferences || customized;
        await this.persist();
        const nextScore = computeSatisfactionScore(state, cfg);
        if (nextScore !== prevScore) {
            this.emitSignal('preferences_invested', prevScore, nextScore);
        }
    }

    async recordVeto(kind, { now = Date.now() } = {}) {
        const state = await this.ensureLoaded(now);
        const cfg = normalizeReviewConfig();
        const score = computeSatisfactionScore(state, cfg);
        if (kind === 'error') state.lastErrorAtMs = now;
        else if (kind === 'empty_search') state.lastEmptyAtMs = now;
        else if (kind === 'manual_refresh') state.lastManualRefreshAtMs = now;
        else if (kind === 'crash') state.lastCrashAtMs = now;
        else return;
        await this.persist();
        this.emitSignal(`veto_${kind}`, score, score);
    }

    async maybeRequestReview(context = {}) {
        if (this.promptedThisSession) return { eligible: false, requested: false, reason: 'already_prompted_session' };
        const now = Number(context.now ?? Date.now());
        const state = await this.ensureLoaded(now);
        const cfg = normalizeReviewConfig();
        const spreadCents = Number.isFinite(Number(context.priceSpreadCents))
            ? Number(context.priceSpreadCents)
            : computePriceSpreadCents(context.stations);
        const stationCount = Number.isFinite(Number(context.stationCount))
            ? Number(context.stationCount)
            : (Array.isArray(context.stations) ? context.stations.length : 0);

        const evaluation = evaluateReviewPromptEligibility(state, cfg, {
            ...context,
            now,
            stationCount,
            priceSpreadCents: spreadCents,
        });

        // Log vetoes whenever a user has enough score or a candidate trigger, so we can calculate exact veto ratios!
        if (!evaluation.eligible) {
            if (evaluation.vetoReasons.length > 0 && (evaluation.meetsScore || evaluation.triggerTier)) {
                const sig = `${evaluation.triggerTier || 'none'}:${evaluation.vetoReasons.join(',')}`;
                if (!this.vetoLoggedSignatures.has(sig)) {
                    this.vetoLoggedSignatures.add(sig);
                    void trackInstallationEvent('review_prompt_vetoed', {
                        vetoReasons: evaluation.vetoReasons.slice(0, 12),
                        reviewScore: evaluation.score,
                        triggerTier: evaluation.triggerTier || 'none',
                        distinctDays: evaluation.distinctDays,
                        hoursSinceInstall: evaluation.hoursSinceInstall,
                        stationCount,
                        priceSpreadCents: spreadCents,
                        loadMs: Math.round(Number(context.loadMs || 0)),
                        configVersion: evaluation.configVersion,
                        eligible: false,
                    });
                }
            }
            return { ...evaluation, requested: false };
        }

        const nativeMod = getNativeReviewModule();
        let requested = false;
        try {
            const res = await nativeMod?.requestStoreReviewAsync?.();
            requested = Boolean(res?.requested);
        } catch {
            requested = false;
        }

        if (requested) {
            this.promptedThisSession = true;
            state.promptTimestampsMs = [...(state.promptTimestampsMs || []), now].slice(-12);
            const ver = String(context.appVersion || '');
            if (ver && !state.promptedVersions.includes(ver)) {
                state.promptedVersions = [...state.promptedVersions, ver].slice(-12);
            }
            await this.persist();
        }

        void trackInstallationEvent('review_prompt_requested', {
            triggerTier: evaluation.triggerTier,
            reviewScore: evaluation.score,
            distinctDays: evaluation.distinctDays,
            attemptNumber: evaluation.attemptNumber,
            hoursSinceInstall: evaluation.hoursSinceInstall,
            appVersion: String(context.appVersion || ''),
            configVersion: evaluation.configVersion,
            stationCount,
            priceSpreadCents: spreadCents,
            loadMs: Math.round(Number(context.loadMs || 0)),
            fuelGrade: String(context.fuelGrade || ''),
            requested,
            eligible: true,
        });
        if (requested) void flushTelemetry();

        return { ...evaluation, requested };
    }
}

export const reviewPromptController = new ReviewPromptController();
export default reviewPromptController;
