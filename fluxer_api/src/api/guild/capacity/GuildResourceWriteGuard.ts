// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomUUID} from 'node:crypto';
import type {GuildID} from '@app/api/BrandedTypes';
import {GuildResourceWriteGuardRepository} from '@app/api/guild/capacity/GuildResourceWriteGuardRepository';
import type {
	GuildResourceKind,
	GuildResourceWriteToken,
	IGuildResourceWriteGuard,
} from '@app/api/guild/capacity/IGuildResourceWriteGuard';
import {Logger} from '@app/api/Logger';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {ThrottledError} from '@fluxer/errors/src/domains/core/ThrottledError';

const activeTokens = new WeakSet<GuildResourceWriteToken>();

export class GuildResourceWriteGuard implements IGuildResourceWriteGuard {
	private readonly owner = randomUUID();

	constructor(private readonly repository = new GuildResourceWriteGuardRepository()) {}

	async withGuildResourceWriteGuard<T>(
		guildId: GuildID,
		resourceKind: GuildResourceKind,
		callback: (token: GuildResourceWriteToken) => Promise<T>,
		token?: GuildResourceWriteToken,
	): Promise<T> {
		if (token) {
			if (token.guildId !== guildId || token.resourceKind !== resourceKind || !activeTokens.has(token)) {
				throw new Error('Guild resource write token is not active for this guild and resource kind');
			}
			return callback(token);
		}
		const lease = Object.freeze({guildId, resourceKind, owner: this.owner, operationId: randomUUID()});
		const deadline = performance.now() + 2000;
		let shouldRelease = false;
		try {
			for (let attempt = 0; attempt < 5 && performance.now() < deadline; attempt++) {
				shouldRelease = true;
				const acquired = await this.repository.acquire(lease);
				shouldRelease = acquired;
				if (acquired) {
					activeTokens.add(lease);
					// A pause beyond the lease or a late timed-out write can admit an extra resource.
					return await callback(lease);
				}
				if (attempt < 4) {
					const delay = Math.min(100 + Math.floor(Math.random() * 250), deadline - performance.now());
					if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
				}
			}
			throw new ThrottledError({code: APIErrorCodes.RATE_LIMITED, retryAfterSeconds: 2});
		} finally {
			activeTokens.delete(lease);
			try {
				if (shouldRelease) await this.repository.release(lease);
			} catch (error) {
				Logger.warn(
					{error, guildId: guildId.toString(), operationId: lease.operationId},
					'Guild resource lease release failed; expiry will release it',
				);
			}
		}
	}
}
