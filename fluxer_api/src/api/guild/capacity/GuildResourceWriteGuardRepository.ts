// SPDX-License-Identifier: AGPL-3.0-or-later

import {executeConditional} from '@app/api/database/CassandraQueryExecution';
import type {GuildResourceWriteToken} from '@app/api/guild/capacity/IGuildResourceWriteGuard';
import {GuildResourceWriteGuards} from '@app/api/Tables';

export class GuildResourceWriteGuardRepository {
	async acquire(token: GuildResourceWriteToken): Promise<boolean> {
		return executeConditional(
			GuildResourceWriteGuards.insertIfNotExistsWithTtl(
				{
					guild_id: token.guildId,
					owner: token.owner,
					operation_id: token.operationId,
					resource_kind: token.resourceKind,
					acquired_at: new Date(),
				},
				30,
			),
		);
	}

	async release(token: GuildResourceWriteToken): Promise<boolean> {
		return executeConditional(
			GuildResourceWriteGuards.conditionalDeleteByPk(
				{guild_id: token.guildId, resource_kind: token.resourceKind},
				{owner: token.owner, operation_id: token.operationId},
			),
		);
	}
}
