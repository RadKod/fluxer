// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ScreenShareContentHint} from '@app/features/voice/utils/CodecCapabilityDetector';
import {
	buildScreenShareOptions,
	buildScreenShareSenderParameters,
	getScreenShareBitrateBps,
	resolveScreenShareDegradationPreference,
	resolveScreenShareFrameRate,
	resolveScreenShareLayering,
	resolveScreenShareQualityPick,
	resolveScreenShareTarget,
} from '@app/features/voice/utils/ScreenShareOptions';
import {describe, expect, it, vi} from 'vitest';

vi.mock('@app/features/voice/utils/NativeAudioCaptureBridge', () => ({
	rememberCapturedDisplayAudioTrack: () => undefined,
}));
vi.mock('@app/features/voice/engine/voice_screen_share_manager/shared', () => ({
	stopMediaTrack: () => undefined,
	stopUnselectedStreamTracks: () => undefined,
}));

const {getDisplayMediaOptions} = await import(
	'@app/features/voice/engine/voice_screen_share_manager/DisplayMediaCapture'
);

function collectKeys(value: unknown, keys: Set<string>): Set<string> {
	if (typeof value !== 'object' || value === null) return keys;
	for (const [key, entry] of Object.entries(value)) {
		keys.add(key);
		collectKeys(entry, keys);
	}
	return keys;
}

function targetOf(
	overrides: {
		mode?: 'gaming' | 'screenshare' | 'custom';
		softwareEncoderClamp?: boolean;
		hintSetting?: ScreenShareContentHint;
	} = {},
) {
	return resolveScreenShareTarget({
		mode: overrides.mode ?? 'screenshare',
		storedResolution: 'medium',
		storedFrameRate: 30,
		entitled: true,
		context: 'display',
		sourceDimensions: null,
		hintSetting: overrides.hintSetting ?? 'auto',
		bitrate: {ceilingBps: 9_000_000, chosenBps: null},
		...(overrides.softwareEncoderClamp === undefined ? {} : {softwareEncoderClamp: overrides.softwareEncoderClamp}),
	});
}

describe('screen share layering', () => {
	it('never asks for temporal layers on the codecs livekit forwards without a dependency descriptor', () => {
		for (const codec of ['h264', 'vp8'] as const) {
			expect(resolveScreenShareLayering({codec, svcSetting: 'auto'}).scalabilityMode).toBeUndefined();
			expect(resolveScreenShareLayering({codec, svcSetting: 'temporal'}).scalabilityMode).toBeUndefined();
		}
	});

	it('keeps temporal layers for the SVC codecs that have one', () => {
		for (const codec of ['av1', 'vp9'] as const) {
			expect(resolveScreenShareLayering({codec, svcSetting: 'auto'}).scalabilityMode).toBe('L1T3');
		}
	});
});

describe('display capture constraints', () => {
	it('asks for no min and no exact, which getDisplayMedia rejects before the picker runs', () => {
		const {captureOptions} = buildScreenShareOptions({
			resolution: 'high',
			frameRate: 60,
			maxBitrate: 6_000_000,
			context: 'display',
			includeAudio: true,
			contentHint: 'text',
			sourceDimensions: {width: 3840, height: 2160},
			preferredDisplaySurface: 'monitor',
		});
		const keys = collectKeys(getDisplayMediaOptions(captureOptions).video, new Set<string>());
		expect(keys.has('min')).toBe(false);
		expect(keys.has('exact')).toBe(false);
	});
});

describe('screen share quality', () => {
	it('keeps both operator and personal profiles without granting their cross product', () => {
		const input = {
			mode: 'custom' as const,
			storedResolution: 'high' as const,
			storedFrameRate: 30,
			entitled: false,
			context: 'display' as const,
			sourceDimensions: null,
			hintSetting: 'auto' as const,
			profile: {
				maxHeight: 1080,
				maxFrameRate: 30,
				profiles: [
					{maxHeight: 720, maxFrameRate: 30},
					{maxHeight: 1080, maxFrameRate: 15},
				],
			},
		};
		expect(resolveScreenShareTarget(input)).toMatchObject({resolution: 'high', frameRate: 15});
		expect(resolveScreenShareTarget({...input, storedResolution: 'medium'})).toMatchObject({
			resolution: 'medium',
			frameRate: 30,
		});
		expect(resolveScreenShareQualityPick(input, {axis: 'frameRate', frameRate: 30})).toBeNull();
		expect(
			resolveScreenShareQualityPick({...input, storedResolution: 'medium'}, {axis: 'resolution', resolution: 'high'}),
		).toEqual({streamingMode: 'custom', screenshareResolution: 'high', videoFrameRate: 15});
	});
	it('allows guild S1 720p60 without allowing 1080p or 4K', () => {
		const input = {
			mode: 'custom' as const,
			storedResolution: 'medium' as const,
			storedFrameRate: 60,
			entitled: false,
			profile: {maxHeight: 720, maxFrameRate: 60},
			context: 'display' as const,
			sourceDimensions: null,
			hintSetting: 'auto' as const,
		};
		expect(resolveScreenShareTarget(input)).toMatchObject({resolution: 'medium', frameRate: 60, tierLimited: false});
		for (const resolution of ['high', 'source'] as const) {
			expect(resolveScreenShareQualityPick(input, {axis: 'resolution', resolution})).toBeNull();
			expect(resolveScreenShareTarget({...input, storedResolution: resolution})).toMatchObject({
				resolution: 'medium',
				frameRate: 60,
				tierLimited: true,
			});
		}
	});

	it('allows guild S2 1080p60 and rejects 4K while personal premium retains 4K', () => {
		const input = {
			mode: 'custom' as const,
			storedResolution: 'high' as const,
			storedFrameRate: 60,
			entitled: false,
			profile: {maxHeight: 1080, maxFrameRate: 60},
			context: 'display' as const,
			sourceDimensions: null,
			hintSetting: 'auto' as const,
		};
		expect(resolveScreenShareTarget(input)).toMatchObject({resolution: 'high', frameRate: 60});
		expect(resolveScreenShareQualityPick(input, {axis: 'resolution', resolution: 'source'})).toBeNull();
		expect(resolveScreenShareTarget({...input, storedResolution: 'source'})).toMatchObject({resolution: 'high'});
		expect(
			resolveScreenShareTarget({...input, profile: {maxHeight: 2160, maxFrameRate: 60}, storedResolution: 'source'}),
		).toMatchObject({resolution: 'source', frameRate: 60});
	});

	it('clamps presets and keeps the software encoder budget below the guild profile', () => {
		const input = {
			mode: 'gaming' as const,
			storedResolution: 'source' as const,
			storedFrameRate: 60,
			entitled: false,
			profile: {maxHeight: 720, maxFrameRate: 60},
			context: 'display' as const,
			sourceDimensions: null,
			hintSetting: 'auto' as const,
		};
		expect(resolveScreenShareTarget(input)).toMatchObject({resolution: 'medium', frameRate: 60});
		expect(resolveScreenShareTarget({...input, softwareEncoderClamp: true})).toMatchObject({
			resolution: 'medium',
			frameRate: 30,
		});
		expect(
			resolveScreenShareQualityPick(
				{...input, mode: 'custom', storedFrameRate: 30},
				{axis: 'frameRate', frameRate: 60},
			),
		).toMatchObject({videoFrameRate: 60});
	});

	it('uses the 1080p30 preset and lands the faster rungs on 60 FPS', () => {
		expect(targetOf()).toMatchObject({resolution: 'high', frameRate: 30});
		expect(resolveScreenShareFrameRate(120)).toBe(60);
		expect(resolveScreenShareFrameRate(90)).toBe(60);
		expect(resolveScreenShareFrameRate(60)).toBe(60);
	});

	it('reads the bitrate off the pixel budget', () => {
		expect(getScreenShareBitrateBps('source', 60, {ceilingBps: 9_000_000, chosenBps: null})).toBe(9_000_000);
	});

	it('publishes the resolved frame rate and the pixel budget bitrate', () => {
		const {publishOptions} = buildScreenShareOptions({
			resolution: 'source',
			frameRate: 90,
			maxBitrate: 9_000_000,
			context: 'display',
			includeAudio: false,
			sourceDimensions: {width: 3840, height: 2160},
		});
		expect(publishOptions.screenShareEncoding).toEqual({
			maxBitrate: 9_000_000,
			maxFramerate: 60,
			priority: 'high',
		});
		expect(publishOptions.degradationPreference).toBe('maintain-resolution');
	});

	it('keeps the motion hint on a game share of a display and lets the encoder balance resolution and frame rate', () => {
		expect(targetOf({mode: 'gaming'})).toMatchObject({
			contentHint: 'motion',
			degradationPreference: 'balanced',
		});
	});

	it('scales a game share capture down to its target before the encoder sees it', () => {
		const {degradationPreference, encodings} = buildScreenShareSenderParameters({
			encodings: [{}],
			target: targetOf({mode: 'gaming'}),
			capture: {width: 1920, height: 1080},
			scalabilityMode: undefined,
		});
		expect(degradationPreference).toBe('balanced');
		expect(encodings[0]?.scaleResolutionDownBy).toBe(1.5);
	});

	it('balances a custom quality share that carries the motion hint', () => {
		expect(targetOf({mode: 'custom', hintSetting: 'motion'})).toMatchObject({
			contentHint: 'motion',
			degradationPreference: 'balanced',
		});
	});

	it('leaves a maintain-framerate capture unscaled for the encoder', () => {
		const target = targetOf({mode: 'custom'});
		const {degradationPreference, encodings} = buildScreenShareSenderParameters({
			encodings: [{}],
			target,
			capture: {width: 1920, height: 1080},
			scalabilityMode: undefined,
		});
		expect(target.contentHint).toBeUndefined();
		expect(degradationPreference).toBe('maintain-framerate');
		expect(encodings[0]?.scaleResolutionDownBy).toBe(1);
	});

	it('starts a higher quality game share at 720p60, the bitrate of 1080p30', () => {
		expect(targetOf({mode: 'gaming'})).toMatchObject({resolution: 'medium', frameRate: 60, maxBitrate: 4_500_000});
	});

	it('keeps the text hint on a screen share of a display', () => {
		expect(targetOf({mode: 'screenshare'})).toMatchObject({
			contentHint: 'text',
			degradationPreference: 'maintain-resolution',
		});
	});

	it('applies the software H.264 clamp', () => {
		expect(targetOf({mode: 'gaming', softwareEncoderClamp: true})).toMatchObject({
			resolution: 'medium',
			frameRate: 30,
			softwareEncoderClamped: true,
		});
	});
});

describe('screen share degradation preference', () => {
	it('keeps device shares balanced', () => {
		expect(
			resolveScreenShareDegradationPreference({
				context: 'device',
				rung: 'medium',
				contentHint: undefined,
				maxBitrate: 3_000_000,
			}),
		).toBe('balanced');
	});

	it('balances a motion share so a narrow uplink cannot shrink the picture without a floor', () => {
		expect(
			resolveScreenShareDegradationPreference({
				context: 'display',
				rung: 'medium',
				contentHint: 'motion',
				maxBitrate: 3_000_000,
			}),
		).toBe('balanced');
	});

	it('holds resolution on a motion share below 500 kbps and balances it from 500 kbps up', () => {
		const motionAt = (maxBitrate: number) =>
			resolveScreenShareDegradationPreference({
				context: 'display',
				rung: 'low_240p',
				contentHint: 'motion',
				maxBitrate,
			});
		expect(motionAt(499_999)).toBe('maintain-resolution');
		expect(motionAt(500_000)).toBe('balanced');
	});

	it('refuses maintain-framerate below the initial frame dropper cliff', () => {
		expect(
			resolveScreenShareDegradationPreference({
				context: 'display',
				rung: 'low_240p',
				contentHint: undefined,
				maxBitrate: 300_000,
			}),
		).toBe('maintain-resolution');
		expect(
			resolveScreenShareDegradationPreference({
				context: 'display',
				rung: 'medium',
				contentHint: undefined,
				maxBitrate: 3_000_000,
			}),
		).toBe('maintain-framerate');
	});
});
