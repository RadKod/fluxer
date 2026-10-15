// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID} from '@app/api/BrandedTypes';
import type {CassandraReadOptions} from '@app/api/database/CassandraQueryExecution';
import type {CassandraParams, PreparedQuery} from '@app/api/database/CassandraTypes';
import {GuildResourceWriteGuards} from '@app/api/Tables';
import {InMemoryCassandraQueryExecutor} from '@app/api/test/InMemoryCassandraQueryExecutor';

// This models lease expiry for unit tests; it is not a Cassandra server integration test.
export class LeaseExecutor extends InMemoryCassandraQueryExecutor {
	private readonly expiry = new Map<string, number>();
	readonly statements: Array<PreparedQuery> = [];

	override async executeQuery<T = Record<string, unknown>, P extends CassandraParams = CassandraParams>(
		query: PreparedQuery<P>,
		readOptions?: CassandraReadOptions,
	): Promise<Array<T>> {
		if (query.kvMeta?.table.name !== 'guild_resource_write_guards') {
			return super.executeQuery<T>(query, readOptions);
		}
		this.statements.push(query);
		const guildId = query.params.guild_id as GuildID;
		const resourceKind = query.params.resource_kind as string;
		const key = `${guildId}:${resourceKind}`;
		if ((this.expiry.get(key) ?? Infinity) <= Date.now()) {
			await super.executeQuery(GuildResourceWriteGuards.deleteByPk({guild_id: guildId, resource_kind: resourceKind}));
			this.expiry.delete(key);
		}
		const rows = await super.executeQuery<T>(query, readOptions);
		if (query.kvMeta.action === 'upsert' && (rows[0] as Record<string, unknown>)?.['[applied]'] === true) {
			const ttl = query.kvMeta.ttlParamName;
			if (ttl) this.expiry.set(key, Date.now() + Number(query.params[ttl]) * 1000);
		}
		return rows;
	}
}
