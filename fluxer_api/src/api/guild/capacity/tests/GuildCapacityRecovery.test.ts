// SPDX-License-Identifier: AGPL-3.0-or-later

import {createGuildID} from '@app/api/BrandedTypes';
import {executeConditional, setCassandraQueryExecutorForTesting} from '@app/api/database/CassandraQueryExecution';
import {GuildResourceWriteGuard} from '@app/api/guild/capacity/GuildResourceWriteGuard';
import {LeaseExecutor} from '@app/api/guild/capacity/tests/LeaseExecutor';
import {GuildResourceWriteGuards} from '@app/api/Tables';
import {afterEach, describe, expect, test, vi} from 'vitest';

const guildId = createGuildID(123n);
const row = {
	guild_id: guildId,
	owner: '0d0777bc-08b7-46e4-ae29-e5baf3bd7d15',
	operation_id: '6d4d384d-f88c-463c-b971-3999d4f8ce00',
	resource_kind: 'emoji',
	acquired_at: new Date(),
};

afterEach(() => {
	setCassandraQueryExecutorForTesting(null);
	vi.useRealTimers();
});

describe('Guild capacity lease recovery', () => {
	test('a crashed writer expires after 30 seconds', async () => {
		vi.useFakeTimers();
		setCassandraQueryExecutorForTesting(new LeaseExecutor());
		await executeConditional(GuildResourceWriteGuards.insertIfNotExistsWithTtl(row, 30));
		vi.setSystemTime(Date.now() + 30000);
		await expect(
			new GuildResourceWriteGuard().withGuildResourceWriteGuard(guildId, 'emoji', async () => 'accepted'),
		).resolves.toBe('accepted');
	});

	test.each(['owner', 'operation_id'] as const)('a mismatched %s cannot remove an active lease', async (field) => {
		setCassandraQueryExecutorForTesting(new LeaseExecutor());
		await new GuildResourceWriteGuard().withGuildResourceWriteGuard(guildId, 'emoji', async (token) => {
			const deleted = await executeConditional(
				GuildResourceWriteGuards.conditionalDeleteByPk(
					{guild_id: guildId, resource_kind: 'emoji'},
					{owner: token.owner, operation_id: token.operationId, [field]: '00000000-0000-4000-8000-000000000000'},
				),
			);
			expect(deleted).toBe(false);
			expect(await executeConditional(GuildResourceWriteGuards.insertIfNotExistsWithTtl(row, 30))).toBe(false);
		});
	});

	test.each([false, true])('finally releases the lease after callback failure=%s', async (fail) => {
		setCassandraQueryExecutorForTesting(new LeaseExecutor());
		const result = new GuildResourceWriteGuard().withGuildResourceWriteGuard(guildId, 'emoji', async () => {
			expect(await executeConditional(GuildResourceWriteGuards.insertIfNotExistsWithTtl(row, 30))).toBe(false);
			if (fail) throw new Error('write timed out');
			return 'ok';
		});
		if (fail) await expect(result).rejects.toThrow('write timed out');
		else await expect(result).resolves.toBe('ok');
		expect(await executeConditional(GuildResourceWriteGuards.insertIfNotExistsWithTtl(row, 30))).toBe(true);
	});

	test('contention attempts five acquisitions and stops within the retry budget', async () => {
		vi.useFakeTimers();
		const executor = new LeaseExecutor();
		setCassandraQueryExecutorForTesting(executor);
		await executeConditional(GuildResourceWriteGuards.insertIfNotExistsWithTtl(row, 30));
		const started = Date.now();
		const callback = vi.fn();
		const result = new GuildResourceWriteGuard()
			.withGuildResourceWriteGuard(guildId, 'emoji', callback)
			.catch((error: unknown) => error);
		await vi.runAllTimersAsync();
		expect(await result).toMatchObject({status: 429});
		expect(callback).not.toHaveBeenCalled();
		expect(executor.statements.filter((query) => query.kvMeta?.action === 'upsert')).toHaveLength(6);
		expect(executor.statements.filter((query) => query.kvMeta?.action === 'delete')).toHaveLength(0);
		expect(Date.now() - started).toBeLessThanOrEqual(2000);
	});

	test.each(['apply_then_timeout', 'timeout_before_apply'] as const)(
		'unknown acquisition %s is conditionally released',
		async (fault) => {
			let failed = false;
			const executor = new LeaseExecutor({
				lwtFault: (query) => {
					if (!failed && query.kvMeta?.ifNotExists) {
						failed = true;
						return fault;
					}
					return undefined;
				},
			});
			setCassandraQueryExecutorForTesting(executor);
			const callback = vi.fn();
			await expect(
				new GuildResourceWriteGuard().withGuildResourceWriteGuard(guildId, 'emoji', callback),
			).rejects.toThrow();
			expect(callback).not.toHaveBeenCalled();
			expect(executor.statements.filter((query) => query.kvMeta?.action === 'delete')).toHaveLength(1);
			expect(await executeConditional(GuildResourceWriteGuards.insertIfNotExistsWithTtl(row, 30))).toBe(true);
		},
	);
});
