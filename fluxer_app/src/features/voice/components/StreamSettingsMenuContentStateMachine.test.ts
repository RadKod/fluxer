// SPDX-License-Identifier: AGPL-3.0-or-later

import {selectStreamSettingsQualityMenuState} from '@app/features/voice/components/StreamSettingsMenuContentStateMachine';
import {resolveScreenShareTarget, type ScreenShareQualityInput} from '@app/features/voice/utils/ScreenShareOptions';
import {describe, expect, it, vi} from 'vitest';

vi.mock('@lingui/core/macro', () => ({msg: (descriptor: unknown) => descriptor}));
vi.mock('@app/features/voice/utils/GpuEncoderCapabilities', () => ({getH264HardwareProfilesSync: () => null}));
vi.mock('@app/features/voice/utils/ScreenShareEnvironment', () => ({}));
vi.mock('@app/features/voice/utils/StreamSettingsUpdatePolicy', () => ({}));

describe('guild video quality menu', () => {
	const menu = (profile: {maxHeight: number; maxFrameRate: number}, showPremiumFeatures = true) => {
		const quality: ScreenShareQualityInput = {
			mode: 'custom',
			storedResolution: 'medium',
			storedFrameRate: 30,
			entitled: false,
			context: 'display',
			...{profile},
		};
		return selectStreamSettingsQualityMenuState({
			quality,
			target: resolveScreenShareTarget({...quality, sourceDimensions: null, hintSetting: 'auto'}),
			showPremiumFeatures,
		});
	};

	it('allows S1 60 FPS without offering 1080p or 4K as a guild benefit', () => {
		const state = menu({maxHeight: 720, maxFrameRate: 60});
		expect(state.frameRates.find(({value}) => value === 60)).toMatchObject({
			premium: false,
			write: {kind: 'write', patch: {streamingMode: 'custom', videoFrameRate: 60}},
		});
		for (const value of ['high', 'source']) {
			expect(state.resolutions.find((option) => option.value === value)).toMatchObject({
				premium: true,
				write: {kind: 'premium'},
			});
		}
	});

	it('allows S2 1080p without unlocking 4K', () => {
		const state = menu({maxHeight: 1080, maxFrameRate: 60});
		expect(state.resolutions.find(({value}) => value === 'high')).toMatchObject({
			premium: false,
			write: {kind: 'write', patch: {streamingMode: 'custom', screenshareResolution: 'high'}},
		});
		expect(state.resolutions.find(({value}) => value === 'source')).toMatchObject({
			premium: true,
			write: {kind: 'premium'},
		});
	});

	it('shows available guild choices when personal premium offers are hidden', () => {
		const state = menu({maxHeight: 1080, maxFrameRate: 60}, false);
		expect(state.resolutions.map(({value}) => value)).toEqual(['low_480p', 'medium', 'high']);
		expect(state.frameRates.map(({value}) => value)).toEqual([15, 30, 60]);
	});
});
