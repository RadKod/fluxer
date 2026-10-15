// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID} from '@app/api/BrandedTypes';
import {ChannelDataRepository} from '@app/api/channel/repositories/ChannelDataRepository';
import {acceptInvite, createChannel, createChannelInvite, createGuild} from '@app/api/channel/tests/ChannelTestUtils';
import {overrideLimits} from '@app/api/feed/tests/FeedTestUtils';
import {GuildResourceWriteGuardRepository} from '@app/api/guild/capacity/GuildResourceWriteGuardRepository';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopGatewayService} from '@app/api/test/NoopGatewayService';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

describe('channel edit category admission', () => {
	let harness: ApiTestHarness;
	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	beforeEach(async () => {
		await harness.reset();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});
	afterAll(async () => {
		await harness.shutdown();
	});

	async function setup() {
		const owner = await createTestAccount(harness);
		const guild = await createGuild(harness, owner.token, 'Category capacity');
		const category = await createChannel(harness, owner.token, guild.id, 'category', ChannelTypes.GUILD_CATEGORY);
		const first = await createChannel(harness, owner.token, guild.id, 'first');
		const second = await createChannel(harness, owner.token, guild.id, 'second');
		overrideLimits({max_channels_per_category: 1});
		return {owner, guild, category, first, second};
	}

	it('admits only one concurrent channel move into the last category slot despite a stale gateway count', async () => {
		const {owner, guild, category, first, second} = await setup();
		const gatewayCount = vi.spyOn(NoopGatewayService.prototype, 'getCategoryChannelCount').mockResolvedValue(0);
		const list = vi.spyOn(ChannelDataRepository.prototype, 'listGuildChannels');
		const upsert = ChannelDataRepository.prototype.upsert;
		vi.spyOn(ChannelDataRepository.prototype, 'upsert').mockImplementation(async function (
			this: ChannelDataRepository,
			...args: Parameters<ChannelDataRepository['upsert']>
		) {
			if (args[0].parent_id?.toString() === category.id) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			return upsert.apply(this, args);
		});
		const results = await Promise.all(
			[first, second].map((channel) =>
				createBuilder<{code?: string}>(harness, owner.token)
					.patch(`/channels/${channel.id}`)
					.body({parent_id: category.id})
					.executeRaw(),
			),
		);
		expect(results.map(({response}) => response.status).sort()).toEqual([200, 400]);
		expect(results.find(({response}) => response.status === 400)?.json.code).toBe(APIErrorCodes.MAX_CATEGORY_CHANNELS);
		expect(gatewayCount).not.toHaveBeenCalled();
		expect(list).toHaveBeenCalledWith(createGuildID(BigInt(guild.id)), 'complete');
		const stored = await new ChannelDataRepository().listGuildChannels(createGuildID(BigInt(guild.id)), 'complete');
		expect(stored.filter((channel) => channel.parentId?.toString() === category.id)).toHaveLength(1);
	});

	it('uses the authoritative count when the gateway incorrectly reports a full category', async () => {
		const {owner, category, first} = await setup();
		vi.spyOn(NoopGatewayService.prototype, 'getCategoryChannelCount').mockResolvedValue(999);
		await createBuilder(harness, owner.token)
			.patch(`/channels/${first.id}`)
			.body({parent_id: category.id})
			.expect(200)
			.execute();
	});

	it('rejects an unauthorized move before acquiring any resource lease', async () => {
		const {owner, guild, category, first} = await setup();
		const member = await createTestAccount(harness);
		const invite = await createChannelInvite(harness, owner.token, guild.system_channel_id!);
		await acceptInvite(harness, member.token, invite.code);
		const acquire = vi.spyOn(GuildResourceWriteGuardRepository.prototype, 'acquire');
		await createBuilder(harness, member.token)
			.patch(`/channels/${first.id}`)
			.body({parent_id: category.id})
			.expect(403)
			.execute();
		expect(acquire).not.toHaveBeenCalled();
	});

	it('does not acquire capacity leases for a rename, unchanged parent, overwrites, or deletion', async () => {
		const {owner, category, first} = await setup();
		await createBuilder(harness, owner.token).patch(`/channels/${first.id}`).body({parent_id: category.id}).execute();
		const acquire = vi.spyOn(GuildResourceWriteGuardRepository.prototype, 'acquire');
		await createBuilder(harness, owner.token)
			.patch(`/channels/${first.id}`)
			.body({name: 'renamed', parent_id: category.id})
			.execute();
		await createBuilder(harness, owner.token)
			.put(`/channels/${first.id}/permissions/${owner.userId}`)
			.body({type: 1, allow: '0', deny: '0'})
			.expect(204)
			.execute();
		await createBuilder(harness, owner.token)
			.delete(`/channels/${first.id}/permissions/${owner.userId}`)
			.expect(204)
			.execute();
		await createBuilder(harness, owner.token).delete(`/channels/${first.id}`).expect(204).execute();
		expect(acquire).not.toHaveBeenCalled();
	});
});
