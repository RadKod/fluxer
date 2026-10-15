// SPDX-License-Identifier: AGPL-3.0-or-later

import {getCameraCaptureDimensions} from '@app/features/voice/engine/v2/VoiceEngineV2AppCameraResolutionPresets';
import {describe, expect, it} from 'vitest';

describe('camera capture quality profiles', () => {
	it.each([
		['high', 720, 30, 1280, 720, 30],
		['high', 720, 60, 1280, 720, 30],
		['high', 1080, 60, 1920, 1080, 30],
		['medium', 1080, 60, 1280, 720, 30],
		['low', 1080, 60, 640, 360, 20],
	] as const)('clamps %s to profile %ip/%ifps', (resolution, maxHeight, maxFrameRate, width, height, frameRate) => {
		expect(getCameraCaptureDimensions(resolution, {maxHeight, maxFrameRate})).toEqual({width, height, frameRate});
	});

	it('preserves the existing default profile for callers without a guild profile', () => {
		expect(getCameraCaptureDimensions('high')).toEqual({width: 1920, height: 1080, frameRate: 30});
	});

	it('uses the allowed frame rate at each height for incomparable personal and guild profiles', () => {
		const profile = {
			maxHeight: 1080,
			maxFrameRate: 30,
			profiles: [
				{maxHeight: 720, maxFrameRate: 30},
				{maxHeight: 1080, maxFrameRate: 15},
			],
		};
		expect(getCameraCaptureDimensions('high', profile)).toEqual({width: 1920, height: 1080, frameRate: 15});
		expect(getCameraCaptureDimensions('medium', profile)).toEqual({width: 1280, height: 720, frameRate: 30});
	});
});
