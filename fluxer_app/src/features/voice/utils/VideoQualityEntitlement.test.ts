// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	getEffectiveVideoQualityProfile,
	hasHigherVideoQuality,
	resolveVideoQualityProfile,
} from '@app/features/voice/utils/VideoQualityEntitlement';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const {resolve, getContext, getChannel} = vi.hoisted(() => ({
	resolve: vi.fn(),
	getContext: vi.fn(),
	getChannel: vi.fn(),
}));
vi.mock('@app/features/app/utils/LimitResolverAdapter', () => ({LimitResolver: {resolve}}));
vi.mock('@app/features/channel/state/Channels', () => ({default: {getChannel}}));
vi.mock('@app/features/voice/engine/VoiceMediaEngineBridge', () => ({
	getVoiceConnectionContextFromMediaEngine: getContext,
}));

describe('personal video entitlement', () => {
	it('does not inherit the selected text guild premium feature', () => {
		resolve.mockImplementation(({context}) => (context?.guildId === null ? 0 : 1));
		expect(hasHigherVideoQuality()).toBe(false);
		expect(resolve).toHaveBeenCalledWith({
			key: 'feature_higher_video_quality',
			fallback: 0,
			context: {guildId: null},
		});
	});
});

describe('effective voice video profile', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resolve.mockImplementation(({fallback}) => fallback);
		getContext.mockReturnValue({
			guildId: 'voice-guild',
			channelId: 'voice-channel',
			connectionId: 'connection',
			connected: true,
			connecting: false,
			reconnecting: false,
			disconnecting: false,
		});
		getChannel.mockReturnValue({guildId: 'voice-guild', isGuildVoice: () => true});
	});

	it('resolves the canonical guild tiers without reducing personal 4K', () => {
		for (const profile of [
			{maxHeight: 720, maxFrameRate: 30},
			{maxHeight: 720, maxFrameRate: 60},
			{maxHeight: 1080, maxFrameRate: 60},
		]) {
			expect(resolveVideoQualityProfile(false, profile)).toEqual(profile);
			expect(resolveVideoQualityProfile(true, profile)).toEqual({maxHeight: 2160, maxFrameRate: 60});
		}
	});

	it('does not fabricate an ungranted height and frame rate combination from an operator override', () => {
		expect(resolveVideoQualityProfile(false, {maxHeight: 1080, maxFrameRate: 15})).toEqual({
			maxHeight: 1080,
			maxFrameRate: 30,
			profiles: [
				{maxHeight: 720, maxFrameRate: 30},
				{maxHeight: 1080, maxFrameRate: 15},
			],
		});
		expect(resolveVideoQualityProfile(true, {maxHeight: 720, maxFrameRate: 120})).toEqual({
			maxHeight: 2160,
			maxFrameRate: 120,
			profiles: [
				{maxHeight: 2160, maxFrameRate: 60},
				{maxHeight: 720, maxFrameRate: 120},
			],
		});
	});

	it('keeps the personal baseline when an operator profile has no supported frame rate', () => {
		expect(resolveVideoQualityProfile(false, {maxHeight: 1080, maxFrameRate: 10})).toEqual({
			maxHeight: 720,
			maxFrameRate: 30,
		});
	});

	it('reads only the active voice guild and follows its downgrade and reconnect', () => {
		let height = 1080;
		let fps = 60;
		resolve.mockImplementation(({key, context, fallback}) => {
			if (context?.guildId !== 'voice-guild') return fallback;
			return key === 'max_guild_video_height' ? height : key === 'max_guild_video_fps' ? fps : 0;
		});
		expect(getEffectiveVideoQualityProfile()).toEqual({maxHeight: 1080, maxFrameRate: 60});
		height = 720;
		expect(getEffectiveVideoQualityProfile()).toEqual({maxHeight: 720, maxFrameRate: 60});
		fps = 30;
		expect(getEffectiveVideoQualityProfile()).toEqual({maxHeight: 720, maxFrameRate: 30});
		fps = 60;
		getContext.mockReturnValue({...getContext(), connected: false, reconnecting: true});
		expect(getEffectiveVideoQualityProfile()).toEqual({maxHeight: 720, maxFrameRate: 60});
		expect(resolve).toHaveBeenCalledWith({
			key: 'max_guild_video_fps',
			fallback: 30,
			context: {guildId: 'voice-guild', traits: []},
			evaluationContext: 'guild',
		});
	});

	it.each(['dm', 'mismatch', 'missing', 'text', 'disconnected', 'disconnecting'] as const)(
		'drops a stale boosted guild when voice context is %s',
		(kind) => {
			resolve.mockImplementation(({key, context, fallback}) =>
				context?.guildId === null
					? 0
					: key === 'max_guild_video_height'
						? 1080
						: key === 'max_guild_video_fps'
							? 60
							: fallback,
			);
			if (kind === 'dm') getContext.mockReturnValue({...getContext(), guildId: null});
			if (kind === 'mismatch') getChannel.mockReturnValue({guildId: 'selected-guild', isGuildVoice: () => true});
			if (kind === 'missing') getChannel.mockReturnValue(undefined);
			if (kind === 'text') getChannel.mockReturnValue({guildId: 'voice-guild', isGuildVoice: () => false});
			if (kind === 'disconnected') getContext.mockReturnValue({...getContext(), connected: false});
			if (kind === 'disconnecting') getContext.mockReturnValue({...getContext(), disconnecting: true});
			expect(getEffectiveVideoQualityProfile()).toEqual({maxHeight: 720, maxFrameRate: 30});
			expect(resolve).toHaveBeenCalledTimes(1);
		},
	);
});
