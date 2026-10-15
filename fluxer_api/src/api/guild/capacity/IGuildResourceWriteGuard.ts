// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID} from '@app/api/BrandedTypes';

export type GuildResourceKind = 'emoji' | 'sticker' | 'channel' | 'role' | 'sound';

export interface GuildResourceWriteToken {
	readonly guildId: GuildID;
	readonly resourceKind: GuildResourceKind;
	readonly owner: string;
	readonly operationId: string;
}

export interface IGuildResourceWriteGuard {
	withGuildResourceWriteGuard<T>(
		guildId: GuildID,
		resourceKind: GuildResourceKind,
		callback: (token: GuildResourceWriteToken) => Promise<T>,
		token?: GuildResourceWriteToken,
	): Promise<T>;
}
