// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const {entitlement} = vi.hoisted(() => ({entitlement: {profile: {maxHeight: 720, maxFrameRate: 60}}}));
vi.mock('@lingui/core/macro', () => ({msg: (descriptor: unknown) => descriptor}));
vi.mock('@app/features/voice/utils/VideoQualityEntitlement', () => ({
	hasHigherVideoQuality: () => false,
	getEffectiveVideoQualityProfile: () => entitlement.profile,
}));

describe('voice settings effective video quality', () => {
	beforeEach(() => {
		window.localStorage.clear();
		entitlement.profile = {maxHeight: 720, maxFrameRate: 60};
	});
	afterEach(() => window.localStorage.clear());

	it('clamps only reads as the guild downgrades and restores the saved preference on upgrade', async () => {
		window.localStorage.setItem(
			'VoiceSettings',
			JSON.stringify({
				cameraResolution: 'high',
				screenshareResolution: 'source',
				videoFrameRate: 60,
				streamingMode: 'custom',
				__mps__: {version: 1},
			}),
		);
		vi.resetModules();
		const settings = (await import('@app/features/voice/state/VoiceSettings')).default;
		const {awaitHydration} = await import('@app/features/platform/utils/MobXPersistence');
		await awaitHydration('VoiceSettings');

		expect(settings.getVideoFrameRate()).toBe(60);
		expect(settings.getScreenshareResolution()).toBe('medium');
		expect(settings.getCameraResolution()).toBe('medium');
		entitlement.profile = {maxHeight: 1080, maxFrameRate: 60};
		expect(settings.getScreenshareResolution()).toBe('high');
		expect(settings.getCameraResolution()).toBe('high');
		entitlement.profile = {maxHeight: 720, maxFrameRate: 30};
		expect(settings.getVideoFrameRate()).toBe(30);
		expect(settings.screenshareResolution).toBe('source');
		expect(settings.videoFrameRate).toBe(60);
		entitlement.profile = {maxHeight: 2160, maxFrameRate: 60};
		expect(settings.getScreenshareResolution()).toBe('source');
		expect(settings.getVideoFrameRate()).toBe(60);
		const saved = JSON.parse(window.localStorage.getItem('VoiceSettings') ?? '{}');
		expect(saved).toMatchObject({screenshareResolution: 'source', videoFrameRate: 60});
	});
});
