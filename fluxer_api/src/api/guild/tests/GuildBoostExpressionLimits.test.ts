// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount, type TestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID} from '@app/api/BrandedTypes';
import {executeConditional} from '@app/api/database/CassandraQueryExecution';
import {getPngDataUrl} from '@app/api/emoji/tests/EmojiTestUtils';
import {GuildResourceWriteGuardRepository} from '@app/api/guild/capacity/GuildResourceWriteGuardRepository';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import {ExpressionAssetPurger} from '@app/api/guild/services/content/ExpressionAssetPurger';
import {createGuild} from '@app/api/guild/tests/GuildTestUtils';
import {AvatarService} from '@app/api/infrastructure/AvatarService';
import {getGuildRepository, getLimitConfigService} from '@app/api/middleware/ServiceSingletons';
import {GuildResourceWriteGuards} from '@app/api/Tables';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {NoopGatewayService} from '@app/api/test/NoopGatewayService';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';

describe('Guild expression capacity', () => {
	let harness: ApiTestHarness;
	let owner: TestAccount;
	let guildId: string;
	beforeEach(async () => {
		harness = await createApiTestHarness();
		owner = await createTestAccount(harness);
		guildId = (await createGuild(harness, owner.token, 'Expressions')).id;
		const limits = getLimitConfigService();
		const snapshot = limits.getConfigSnapshot();
		vi.spyOn(limits, 'getConfigSnapshot').mockReturnValue({
			...snapshot,
			rules: [{id: 'one_expression', limits: {max_guild_emojis: 1, max_guild_stickers: 1}}],
		});
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await harness?.shutdown();
	});

	test.each(['emojis', 'stickers'] as const)('%s competing single creates use the final slot once', async (kind) => {
		const make = (name: string) =>
			createBuilder(harness, owner.token)
				.post(`/guilds/${guildId}/${kind}`)
				.body({name, image: getPngDataUrl(), ...(kind === 'stickers' ? {tags: ['test']} : {})})
				.execute();
		const results = await Promise.allSettled([make('first'), make('second')]);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
		const repository = getGuildRepository();
		const persisted =
			kind === 'emojis'
				? await repository.listEmojis(createGuildID(BigInt(guildId)))
				: await repository.listStickers(createGuildID(BigInt(guildId)));
		expect(persisted).toHaveLength(1);
	});

	test.each(['emojis', 'stickers'] as const)('%s bulk and single creates share capacity', async (kind) => {
		const data = {name: 'expression', image: getPngDataUrl(), ...(kind === 'stickers' ? {tags: ['test']} : {})};
		const results = await Promise.allSettled([
			createBuilder(harness, owner.token).post(`/guilds/${guildId}/${kind}`).body(data).execute(),
			createBuilder<{success: Array<unknown>; failed: Array<unknown>}>(harness, owner.token)
				.post(`/guilds/${guildId}/${kind}/bulk`)
				.body({[kind]: [data, {...data, name: 'another'}]})
				.execute(),
		]);
		const bulk = results[1];
		expect(bulk.status).toBe('fulfilled');
		if (bulk.status !== 'fulfilled') throw bulk.reason;
		expect(Number(results[0].status === 'fulfilled') + bulk.value.success.length).toBe(1);
		expect(await listExpressions(kind)).toHaveLength(1);
	});

	test.each(['emojis', 'stickers'] as const)('%s source clone and single create share capacity', async (kind) => {
		const source = await createGuild(harness, owner.token, 'Source');
		const data = {name: 'source', image: getPngDataUrl(), ...(kind === 'stickers' ? {tags: ['test']} : {})};
		const original = await createBuilder<{id: string}>(harness, owner.token)
			.post(`/guilds/${source.id}/${kind}`)
			.body(data)
			.execute();
		await createBuilder(harness, '')
			.post(`/test/guilds/${source.id}/features`)
			.body({add_features: [kind === 'emojis' ? 'CLONE_EMOJI_ENABLED' : 'CLONE_STICKER_ENABLED']})
			.execute();
		const results = await Promise.allSettled([
			createBuilder(harness, owner.token).post(`/guilds/${guildId}/${kind}`).body(data).execute(),
			createBuilder(harness, owner.token)
				.post(`/guilds/${guildId}/${kind}/clone`)
				.body({[kind === 'emojis' ? 'source_emoji_id' : 'source_sticker_id']: original.id})
				.execute(),
		]);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(await listExpressions(kind)).toHaveLength(1);
	});

	test.each(['emojis', 'stickers'] as const)(
		'%s delete and competing creates do not oversubscribe the freed slot',
		async (kind) => {
			const data = {name: 'old', image: getPngDataUrl(), ...(kind === 'stickers' ? {tags: ['test']} : {})};
			const old = await createBuilder<{id: string}>(harness, owner.token)
				.post(`/guilds/${guildId}/${kind}`)
				.body(data)
				.execute();
			const repository = getGuildRepository();
			let entered!: () => void;
			const removed = new Promise<void>((resolve) => {
				entered = resolve;
			});
			if (kind === 'emojis') {
				const original = repository.deleteEmoji.bind(repository);
				vi.spyOn(GuildRepository.prototype, 'deleteEmoji').mockImplementation(async (...args) => {
					await original(...args);
					entered();
					await new Promise((resolve) => setTimeout(resolve, 30));
				});
			} else {
				const original = repository.deleteSticker.bind(repository);
				vi.spyOn(GuildRepository.prototype, 'deleteSticker').mockImplementation(async (...args) => {
					await original(...args);
					entered();
					await new Promise((resolve) => setTimeout(resolve, 30));
				});
			}
			const deleting = createBuilder(harness, owner.token)
				.delete(`/guilds/${guildId}/${kind}/${old.id}`)
				.expect(204)
				.execute();
			await removed;
			const results = await Promise.allSettled(
				['first', 'second'].map((name) =>
					createBuilder(harness, owner.token)
						.post(`/guilds/${guildId}/${kind}`)
						.body({...data, name})
						.execute(),
				),
			);
			await deleting;
			expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
			const persisted = await listExpressions(kind);
			expect(persisted).toHaveLength(1);
			expect(persisted[0].id.toString()).not.toBe(old.id);
		},
	);

	test.each(['emojis', 'stickers'] as const)(
		'%s bulk returns partial success even when another writer acquires after release',
		async (kind) => {
			const repository = new GuildResourceWriteGuardRepository();
			const release = repository.release.bind(repository);
			let intervened = false;
			vi.spyOn(GuildResourceWriteGuardRepository.prototype, 'release').mockImplementation(async (token) => {
				const released = await release(token);
				if (!intervened && released) {
					intervened = true;
					await executeConditional(
						GuildResourceWriteGuards.insertIfNotExistsWithTtl(
							{
								guild_id: token.guildId,
								owner: '329a6fcf-574d-4dbc-806f-e6a810f7b417',
								operation_id: '0e6cbb31-70ee-44dd-8b8f-c1446a4b38f5',
								resource_kind: 'channel',
								acquired_at: new Date(),
							},
							30,
						),
					);
				}
				return released;
			});
			const dispatch = vi.spyOn(NoopGatewayService.prototype, 'dispatchGuild');
			const data = {name: 'first', image: getPngDataUrl(), ...(kind === 'stickers' ? {tags: ['test']} : {})};
			const response = await createBuilder<{success: Array<{id: string}>; failed: Array<{name: string}>}>(
				harness,
				owner.token,
			)
				.post(`/guilds/${guildId}/${kind}/bulk`)
				.body({[kind]: [data, {...data, name: 'second'}]})
				.execute();
			expect(response.success).toHaveLength(1);
			expect(response.failed).toEqual([expect.objectContaining({name: 'second'})]);
			const persisted = await listExpressions(kind);
			expect(persisted.map((entry) => entry.id.toString())).toEqual(response.success.map((entry) => entry.id));
			const updates = dispatch.mock.calls
				.map(([params]) => params)
				.filter((params) => params.event === (kind === 'emojis' ? 'GUILD_EMOJIS_UPDATE' : 'GUILD_STICKERS_UPDATE'));
			expect(updates).toHaveLength(1);
			expect(updates[0].data).toEqual({[kind]: [expect.objectContaining({id: response.success[0].id})]});
			expect(intervened).toBe(true);
		},
	);

	test.each(['emojis', 'stickers'] as const)('%s unauthorized modifications never acquire capacity', async (kind) => {
		const original = await createBuilder<{id: string}>(harness, owner.token)
			.post(`/guilds/${guildId}/${kind}`)
			.body({name: 'existing', image: getPngDataUrl(), ...(kind === 'stickers' ? {tags: ['test']} : {})})
			.execute();
		const outsider = await createTestAccount(harness);
		const acquire = vi.spyOn(GuildResourceWriteGuardRepository.prototype, 'acquire');
		for (const method of ['patch', 'delete'] as const) {
			const request = createBuilder(harness, outsider.token)[method](`/guilds/${guildId}/${kind}/${original.id}`);
			if (method === 'patch') request.body({name: 'changed', ...(kind === 'stickers' ? {tags: ['test']} : {})});
			await expect(request.expect(200).execute()).rejects.toThrow(/Expected 200, got (403|404):/);
		}
		expect(acquire).not.toHaveBeenCalled();
	});

	test.each(['emojis', 'stickers'] as const)('%s authorized metadata updates do not acquire capacity', async (kind) => {
		const original = await createBuilder<{id: string}>(harness, owner.token)
			.post(`/guilds/${guildId}/${kind}`)
			.body({name: 'existing', image: getPngDataUrl(), ...(kind === 'stickers' ? {tags: ['test']} : {})})
			.execute();
		const acquire = vi.spyOn(GuildResourceWriteGuardRepository.prototype, 'acquire');
		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guildId}/${kind}/${original.id}`)
			.body({name: 'changed', ...(kind === 'stickers' ? {tags: ['test']} : {})})
			.execute();
		expect(acquire).not.toHaveBeenCalled();
	});

	test.each(['emojis', 'stickers'] as const)(
		'%s bulk of 50 holds capacity only for one count and writes',
		async (kind) => {
			const limits = getLimitConfigService();
			vi.mocked(limits.getConfigSnapshot).mockReturnValue({
				...limits.getConfigSnapshot(),
				rules: [{id: 'fifty', limits: {max_guild_emojis: 50, max_guild_stickers: 50}}],
			});
			let held = false;
			const repository = new GuildResourceWriteGuardRepository();
			const acquire = repository.acquire.bind(repository);
			const release = repository.release.bind(repository);
			vi.spyOn(GuildResourceWriteGuardRepository.prototype, 'acquire').mockImplementation(async (...args) => {
				held = await acquire(...args);
				return held;
			});
			vi.spyOn(GuildResourceWriteGuardRepository.prototype, 'release').mockImplementation(async (...args) => {
				held = false;
				return release(...args);
			});
			const remoteWhileHeld: Array<string> = [];
			const track = <T extends object, K extends keyof T>(target: T, method: K) => {
				const original = target[method] as (...args: Array<unknown>) => unknown;
				vi.spyOn(target, method as never).mockImplementation(function (this: T, ...args: Array<unknown>) {
					if (held) remoteWhileHeld.push(String(method));
					return original.apply(this, args);
				} as never);
			};
			for (const method of ['getGuildData', 'getUserPermissions', 'checkPermission', 'dispatchGuild'] as const)
				track(NoopGatewayService.prototype, method);
			track(AvatarService.prototype, kind === 'emojis' ? 'uploadEmoji' : 'uploadSticker');
			let countsWhileHeld = 0;
			if (kind === 'emojis') {
				const count = GuildRepository.prototype.listEmojis;
				vi.spyOn(GuildRepository.prototype, 'listEmojis').mockImplementation(function (this: GuildRepository, id) {
					if (held) countsWhileHeld++;
					return count.call(this, id);
				});
			} else {
				const count = GuildRepository.prototype.listStickers;
				vi.spyOn(GuildRepository.prototype, 'listStickers').mockImplementation(function (this: GuildRepository, id) {
					if (held) countsWhileHeld++;
					return count.call(this, id);
				});
			}
			const data = {image: getPngDataUrl(), ...(kind === 'stickers' ? {tags: ['test']} : {})};
			const response = await createBuilder<{success: Array<unknown>; failed: Array<unknown>}>(harness, owner.token)
				.post(`/guilds/${guildId}/${kind}/bulk`)
				.body({[kind]: Array.from({length: 50}, (_, i) => ({...data, name: `item${i}`}))})
				.execute();
			expect(response.success).toHaveLength(50);
			expect(response.failed).toHaveLength(0);
			expect(remoteWhileHeld).toEqual([]);
			expect(countsWhileHeld).toBe(1);
		},
	);

	test.each(['emojis', 'stickers'] as const)(
		'%s bulk stops decoding when the preliminary slots are filled',
		async (kind) => {
			const process = vi.spyOn(AvatarService.prototype, kind === 'emojis' ? 'processEmoji' : 'processSticker');
			const data = {image: getPngDataUrl(), ...(kind === 'stickers' ? {tags: ['test']} : {})};
			const response = await createBuilder<{success: Array<unknown>; failed: Array<unknown>}>(harness, owner.token)
				.post(`/guilds/${guildId}/${kind}/bulk`)
				.body({[kind]: ['first', 'second', 'third'].map((name) => ({...data, name}))})
				.execute();
			expect(response.success).toHaveLength(1);
			expect(response.failed).toHaveLength(2);
			expect(process).toHaveBeenCalledTimes(1);
		},
	);

	test.each(['emojis', 'stickers'] as const)('%s bulk cleans rejected prepared assets after release', async (kind) => {
		const repository = new GuildResourceWriteGuardRepository();
		const acquire = repository.acquire.bind(repository);
		const release = repository.release.bind(repository);
		let held = false;
		vi.spyOn(GuildResourceWriteGuardRepository.prototype, 'acquire').mockImplementation(async (...args) => {
			const limits = getLimitConfigService();
			vi.mocked(limits.getConfigSnapshot).mockReturnValue({
				...limits.getConfigSnapshot(),
				rules: [{id: 'none', limits: {max_guild_emojis: 0, max_guild_stickers: 0}}],
			});
			held = await acquire(...args);
			return held;
		});
		vi.spyOn(GuildResourceWriteGuardRepository.prototype, 'release').mockImplementation(async (...args) => {
			held = false;
			return release(...args);
		});
		const cleanupHeld: Array<boolean> = [];
		const purge = vi
			.spyOn(ExpressionAssetPurger.prototype, kind === 'emojis' ? 'purgeEmoji' : 'purgeSticker')
			.mockImplementation(async () => {
				cleanupHeld.push(held);
			});
		const response = await createBuilder<{success: Array<unknown>; failed: Array<unknown>}>(harness, owner.token)
			.post(`/guilds/${guildId}/${kind}/bulk`)
			.body({[kind]: [{name: 'rejected', image: getPngDataUrl(), ...(kind === 'stickers' ? {tags: ['test']} : {})}]})
			.execute();
		expect(response.success).toHaveLength(0);
		expect(response.failed).toHaveLength(1);
		expect(purge).toHaveBeenCalledTimes(1);
		expect(cleanupHeld).toEqual([false]);
	});

	test.each(['emojis', 'stickers'] as const)(
		'%s bulk reserves a slot for a write that applies before timing out',
		async (kind) => {
			const limits = getLimitConfigService();
			const snapshot = limits.getConfigSnapshot();
			vi.mocked(limits.getConfigSnapshot).mockReturnValue({
				...snapshot,
				rules: [{id: 'two', limits: {max_guild_emojis: 2, max_guild_stickers: 2}}],
			});
			const guards = new GuildResourceWriteGuardRepository();
			const acquire = guards.acquire.bind(guards);
			vi.spyOn(GuildResourceWriteGuardRepository.prototype, 'acquire').mockImplementation(async (...args) => {
				vi.mocked(limits.getConfigSnapshot).mockReturnValue(snapshot);
				return acquire(...args);
			});
			let attempted = 0;
			if (kind === 'emojis') {
				const upsert = GuildRepository.prototype.upsertEmoji;
				vi.spyOn(GuildRepository.prototype, 'upsertEmoji').mockImplementation(async function (
					this: GuildRepository,
					row,
				) {
					attempted++;
					await upsert.call(this, row);
					throw new Error('write timed out after applying');
				});
			} else {
				const upsert = GuildRepository.prototype.upsertSticker;
				vi.spyOn(GuildRepository.prototype, 'upsertSticker').mockImplementation(async function (
					this: GuildRepository,
					row,
				) {
					attempted++;
					await upsert.call(this, row);
					throw new Error('write timed out after applying');
				});
			}
			const purge = vi
				.spyOn(ExpressionAssetPurger.prototype, kind === 'emojis' ? 'purgeEmoji' : 'purgeSticker')
				.mockResolvedValue(undefined);
			const response = await createBuilder<{success: Array<unknown>; failed: Array<unknown>}>(harness, owner.token)
				.post(`/guilds/${guildId}/${kind}/bulk`)
				.body({
					[kind]: ['first', 'second'].map((name) => ({
						name,
						image: getPngDataUrl(),
						...(kind === 'stickers' ? {tags: ['test']} : {}),
					})),
				})
				.execute();
			expect(response.success).toHaveLength(0);
			expect(response.failed).toHaveLength(2);
			expect(attempted).toBe(1);
			const persisted = await listExpressions(kind);
			expect(persisted).toHaveLength(1);
			expect(purge).toHaveBeenCalledTimes(1);
			expect(purge).not.toHaveBeenCalledWith(persisted[0].id.toString());
		},
	);

	async function listExpressions(kind: 'emojis' | 'stickers') {
		const repository = getGuildRepository();
		return kind === 'emojis'
			? repository.listEmojis(createGuildID(BigInt(guildId)))
			: repository.listStickers(createGuildID(BigInt(guildId)));
	}
});
