// SPDX-License-Identifier: AGPL-3.0-or-later

import Guilds from '@app/features/guild/state/Guilds';
import {getCameraCaptureDimensions} from '@app/features/voice/engine/v2/VoiceEngineV2AppCameraResolutionPresets';
import {getEffectiveVideoQualityProfile} from '@app/features/voice/utils/VideoQualityEntitlement';
import {GuildFeatures} from '@fluxer/constants/src/GuildConstants';
import {compareStructural, reaction} from 'mobx';
import {describe, expect, it, vi} from 'vitest';

vi.mock('@app/features/app/state/RuntimeConfig', () => ({
	default: {
		localInstanceDomain: 'test.local',
		getSnapshotOrNull: () => ({
			limits: {
				traitDefinitions: [],
				rules: [
					{id: 'base', limits: {feature_higher_video_quality: 0, max_guild_video_height: 720, max_guild_video_fps: 30}},
					{
						id: 'level2',
						filters: {guildFeatures: ['BOOST_LEVEL_2']},
						limits: {max_guild_video_height: 1080, max_guild_video_fps: 60},
					},
				],
			},
		}),
	},
}));
vi.mock('@app/features/app/state/InstanceSnapshotStore', () => ({default: {}}));
vi.mock('@app/features/navigation/utils/RouterUtils', () => ({}));
vi.mock('@app/features/navigation/state/SelectedChannel', () => ({default: {currentChannelId: null}}));
vi.mock('@app/features/navigation/state/SelectedGuild', () => ({default: {selectedGuildId: 'other-guild'}}));
vi.mock('@app/features/theme/fonts/ScriptFontLoader', () => ({noteText: () => {}}));
vi.mock('@app/features/user/state/Users', () => ({default: {getCurrentUser: () => ({traits: []})}}));
vi.mock('@app/features/channel/state/Channels', () => ({
	default: {getChannel: () => ({guildId: 'voice-guild', isGuildVoice: () => true})},
}));
vi.mock('@app/features/voice/engine/VoiceMediaEngineBridge', () => ({
	getVoiceConnectionContextFromMediaEngine: () => ({
		guildId: 'voice-guild',
		channelId: 'voice-channel',
		connected: true,
	}),
}));

describe('video entitlement reactive limit chain', () => {
	it('downgrades an observed active camera through the real guild store, context and limit resolver', () => {
		const wireGuild = {
			id: 'voice-guild',
			name: 'Voice',
			icon: null,
			owner_id: 'owner',
			roles: [],
			features: [GuildFeatures.BOOST_LEVEL_2],
		};
		Guilds.handleGuildCreate({id: wireGuild.id, properties: wireGuild, roles: []} as never);
		const captures: Array<{width: number; height: number; frameRate: number}> = [];
		const profiles: Array<{maxHeight: number; maxFrameRate: number}> = [];
		const dispose = reaction(
			() => getEffectiveVideoQualityProfile(),
			(profile) => {
				profiles.push(profile);
				captures.push(getCameraCaptureDimensions('high', profile));
			},
			{fireImmediately: true, equals: compareStructural},
		);
		try {
			Guilds.handleGuildUpdate({...wireGuild, features: []} as never);
			expect(profiles).toEqual([
				{maxHeight: 1080, maxFrameRate: 60},
				{maxHeight: 720, maxFrameRate: 30},
			]);
			expect(captures).toEqual([
				{width: 1920, height: 1080, frameRate: 30},
				{width: 1280, height: 720, frameRate: 30},
			]);
		} finally {
			dispose();
			Guilds.handleGatewayReady({guilds: []});
		}
	});
});
