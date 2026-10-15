// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID, createStickerID, createUserID} from '@app/api/BrandedTypes';
import * as CassandraQueryExecution from '@app/api/database/CassandraQueryExecution';
import type {GuildStickerRow} from '@app/api/database/types/GuildTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {AvatarService} from '@app/api/infrastructure/AvatarService';
import {GuildStickers, GuildStickersByStickerId} from '@app/api/Tables';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {HTTP_STATUS} from '@app/api/test/TestConstants';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

interface StickerCollectionResponse {
	type: 'guild_collection';
	data: {stickers: Array<{id: string; name: string; animated: boolean}>};
}

describe('RPC legacy sticker migration', () => {
	let harness: ApiTestHarness;
	beforeEach(async () => {
		harness = await createApiTestHarness();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await harness?.shutdown();
	});

	async function fixture(version: number | null = 1) {
		const owner = await createTestAccount(harness);
		const guild = await createGuild(harness, owner.token, 'Sticker migration');
		const guildId = createGuildID(BigInt(guild.id));
		const stickerId = createStickerID(910004n);
		const repository = new GuildRepository();
		const row = {
			guild_id: guildId,
			sticker_id: stickerId,
			name: 'Original',
			description: null,
			animated: null,
			tags: null,
			creator_id: createUserID(BigInt(owner.userId)),
			version,
		} as unknown as GuildStickerRow;
		await CassandraQueryExecution.upsertOne(GuildStickers.insert(row));
		await CassandraQueryExecution.upsertOne(GuildStickersByStickerId.insert(row));
		const load = async () =>
			createBuilder<StickerCollectionResponse>(harness, '')
				.post('/test/rpc-session-init')
				.body({type: 'guild_collection', guild_id: guild.id, collection: 'stickers'})
				.expect(HTTP_STATUS.OK)
				.execute();
		return {guildId, stickerId, repository, load};
	}

	it.each([1, null])('updates both existing rows with legacy version %s', async (version) => {
		const f = await fixture(version);
		vi.spyOn(AvatarService.prototype, 'checkStickerAnimated').mockResolvedValue(true);
		const result = await f.load();
		expect(result.data.stickers).toEqual([expect.objectContaining({name: 'Original', animated: true})]);
		expect((await f.repository.getSticker(f.stickerId, f.guildId))?.animated).toBe(true);
		expect((await f.repository.getStickerById(f.stickerId))?.animated).toBe(true);
	});

	it('does not recreate a sticker deleted during the media probe', async () => {
		const f = await fixture();
		vi.spyOn(AvatarService.prototype, 'checkStickerAnimated').mockImplementation(async () => {
			await f.repository.deleteSticker(f.guildId, f.stickerId);
			return true;
		});
		const result = await f.load();
		expect(await f.repository.getSticker(f.stickerId, f.guildId)).toBeNull();
		expect(await f.repository.getStickerById(f.stickerId)).toBeNull();
		expect(result.data.stickers).toEqual([]);
	});

	it('does not overwrite a newer sticker change made during the media probe', async () => {
		const f = await fixture();
		vi.spyOn(AvatarService.prototype, 'checkStickerAnimated').mockImplementation(async () => {
			const current = (await f.repository.getSticker(f.stickerId, f.guildId))!;
			await f.repository.upsertSticker({...current.toRow(), name: 'Renamed', animated: false});
			return true;
		});
		const result = await f.load();
		expect(result.data.stickers).toEqual([expect.objectContaining({name: 'Renamed', animated: false})]);
		expect((await f.repository.getStickerById(f.stickerId))?.name).toBe('Renamed');
	});

	it('does not recreate the index when deletion follows the canonical conditional write', async () => {
		const f = await fixture();
		vi.spyOn(AvatarService.prototype, 'checkStickerAnimated').mockResolvedValue(true);
		const execute = CassandraQueryExecution.executeConditional;
		vi.spyOn(CassandraQueryExecution, 'executeConditional').mockImplementation(async (query) => {
			const applied = await execute(query);
			if (query.kvMeta?.table.name === 'guild_stickers' && applied) {
				await f.repository.deleteSticker(f.guildId, f.stickerId);
			}
			return applied;
		});
		const result = await f.load();
		expect(await f.repository.getSticker(f.stickerId, f.guildId)).toBeNull();
		expect(await f.repository.getStickerById(f.stickerId)).toBeNull();
		expect(result.data.stickers).toEqual([]);
	});
});
