// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID} from '@app/api/BrandedTypes';
import {setCassandraQueryExecutorForTesting} from '@app/api/database/CassandraQueryExecution';
import {GuildResourceWriteGuard} from '@app/api/guild/capacity/GuildResourceWriteGuard';
import {LeaseExecutor} from '@app/api/guild/capacity/tests/LeaseExecutor';
import {afterEach, describe, expect, test, vi} from 'vitest';

const guildId = createGuildID(123n);

afterEach(() => {
	setCassandraQueryExecutorForTesting(null);
	vi.useRealTimers();
});

describe('Guild resource admission', () => {
	test('two independent services accept one writer for the final slot', async () => {
		const executor = new LeaseExecutor();
		setCassandraQueryExecutorForTesting(executor);
		const first = new GuildResourceWriteGuard();
		const second = new GuildResourceWriteGuard();
		let count = 4;
		const write = async () => {
			const authoritativeCount = count;
			await new Promise((resolve) => setTimeout(resolve, 20));
			if (authoritativeCount >= 5) throw new Error('full');
			count++;
		};
		const results = await Promise.allSettled([
			first.withGuildResourceWriteGuard(guildId, 'emoji', write),
			second.withGuildResourceWriteGuard(guildId, 'emoji', write),
		]);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
		expect(count).toBe(5);
	});

	test('guilds do not share a lease', async () => {
		setCassandraQueryExecutorForTesting(new LeaseExecutor());
		let release!: () => void;
		let entered!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const first = new GuildResourceWriteGuard().withGuildResourceWriteGuard(guildId, 'channel', async () => {
			entered();
			await blocked;
		});
		await started;
		await expect(
			new GuildResourceWriteGuard().withGuildResourceWriteGuard(createGuildID(456n), 'role', async () => 'ok'),
		).resolves.toBe('ok');
		release();
		await first;
	});

	test('resource kinds in one guild do not share a lease', async () => {
		setCassandraQueryExecutorForTesting(new LeaseExecutor());
		await new GuildResourceWriteGuard().withGuildResourceWriteGuard(guildId, 'role', async () => {
			await expect(
				new GuildResourceWriteGuard().withGuildResourceWriteGuard(guildId, 'emoji', async () => 'created'),
			).resolves.toBe('created');
		});
	});

	test('nested calls pass the active token across service instances without acquiring again', async () => {
		const executor = new LeaseExecutor();
		setCassandraQueryExecutorForTesting(executor);
		const first = new GuildResourceWriteGuard();
		const second = new GuildResourceWriteGuard();
		await first.withGuildResourceWriteGuard(guildId, 'channel', async (token) => {
			await second.withGuildResourceWriteGuard(
				guildId,
				'channel',
				async (nested) => {
					expect(nested).toBe(token);
				},
				token,
			);
		});
		expect(executor.statements.filter((query) => query.kvMeta?.action === 'upsert')).toHaveLength(1);
	});

	test('a copied or completed token cannot bypass acquisition', async () => {
		setCassandraQueryExecutorForTesting(new LeaseExecutor());
		const guard = new GuildResourceWriteGuard();
		const token = await guard.withGuildResourceWriteGuard(guildId, 'emoji', async (active) => {
			await expect(guard.withGuildResourceWriteGuard(guildId, 'role', async () => undefined, active)).rejects.toThrow();
			await expect(
				guard.withGuildResourceWriteGuard(guildId, 'emoji', async () => undefined, {...active}),
			).rejects.toThrow();
			await expect(
				guard.withGuildResourceWriteGuard(createGuildID(456n), 'emoji', async () => undefined, active),
			).rejects.toThrow();
			return active;
		});
		await expect(guard.withGuildResourceWriteGuard(guildId, 'emoji', async () => undefined, token)).rejects.toThrow();
	});
});
