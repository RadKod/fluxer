// SPDX-License-Identifier: AGPL-3.0-or-later

import {createStickerID, type GuildID, type StickerID, type UserID} from '@app/api/BrandedTypes';
import {getContentMessage} from '@app/api/content_i18n/ContentI18n';
import {GuildResourceWriteGuard} from '@app/api/guild/capacity/GuildResourceWriteGuard';
import type {GuildResourceWriteToken} from '@app/api/guild/capacity/IGuildResourceWriteGuard';
import {mapGuildStickersWithUsersToResponse, mapGuildStickerToResponse} from '@app/api/guild/GuildModel';
import type {IGuildRepositoryAggregate} from '@app/api/guild/repositories/IGuildRepositoryAggregate';
import type {ContentHelpers} from '@app/api/guild/services/content/ContentHelpers';
import type {ExpressionAssetPurger} from '@app/api/guild/services/content/ExpressionAssetPurger';
import type {AvatarService} from '@app/api/infrastructure/AvatarService';
import {contentModerationService} from '@app/api/infrastructure/ContentModerationService';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {ISnowflakeService} from '@app/api/infrastructure/ISnowflakeService';
import type {UserCacheService} from '@app/api/infrastructure/UserCacheService';
import type {LimitConfigService} from '@app/api/limits/LimitConfigService';
import {createLimitMatchContext} from '@app/api/limits/LimitMatchContextBuilder';
import type {RequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import type {GuildSticker} from '@app/api/models/GuildSticker';
import type {User} from '@app/api/models/User';
import {getCachedUserPartialResponse} from '@app/api/user/UserCacheHelpers';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {GuildFeatures} from '@fluxer/constants/src/GuildConstants';
import type {LimitKey} from '@fluxer/constants/src/LimitConfigMetadata';
import {MAX_GUILD_EXPRESSION_SLOTS_UNLIMITED, MAX_GUILD_STICKERS} from '@fluxer/constants/src/LimitConstants';
import {MissingAccessError} from '@fluxer/errors/src/domains/core/MissingAccessError';
import {MaxGuildStickersStaticError} from '@fluxer/errors/src/domains/guild/MaxGuildStickersStaticError';
import {UnknownGuildError} from '@fluxer/errors/src/domains/guild/UnknownGuildError';
import {UnknownGuildStickerError} from '@fluxer/errors/src/domains/guild/UnknownGuildStickerError';
import {FluxerError} from '@fluxer/errors/src/FluxerError';
import {getErrorMessageUnsafe} from '@fluxer/errors/src/i18n/ErrorI18n';
import {resolveLimit} from '@fluxer/limits/src/LimitResolver';
import type {
	GuildStickerResponse,
	GuildStickerWithUserResponse,
} from '@fluxer/schema/src/domains/guild/GuildEmojiSchemas';
import type {UserPartialResponse} from '@fluxer/schema/src/domains/user/UserResponseSchemas';

export class StickerService {
	private readonly resourceWriteGuard = new GuildResourceWriteGuard();
	constructor(
		private readonly guildRepository: IGuildRepositoryAggregate,
		private readonly userCacheService: UserCacheService,
		private readonly gatewayService: IGatewayService,
		private readonly avatarService: AvatarService,
		private readonly snowflakeService: ISnowflakeService,
		private readonly contentHelpers: ContentHelpers,
		private readonly assetPurger: ExpressionAssetPurger,
		private readonly limitConfigService: LimitConfigService,
	) {}

	private resolveGuildLimit(key: LimitKey, fallback: number, guildFeatures: Iterable<string> | null): number {
		const ctx = createLimitMatchContext({user: null, guildFeatures});
		const resolved = resolveLimit(this.limitConfigService.getConfigSnapshot(), ctx, key, {
			evaluationContext: 'guild',
		});
		if (!Number.isFinite(resolved) || resolved < 0) {
			return fallback;
		}
		return Math.floor(resolved);
	}

	private getLocalizedBulkCreateError(error: unknown, locale: string | null | undefined): string {
		if (error instanceof FluxerError) {
			return getErrorMessageUnsafe(error.code, locale, error.messageVariables, error.message);
		}
		return getContentMessage('guild.bulk_create.unknown_error', locale);
	}

	async getStickers(params: {
		userId: UserID;
		guildId: GuildID;
		requestCache: RequestCache;
	}): Promise<Array<GuildStickerWithUserResponse>> {
		const {userId, guildId, requestCache} = params;
		await this.contentHelpers.getGuildData({userId, guildId});
		const stickers = await this.guildRepository.listStickers(guildId);
		return await mapGuildStickersWithUsersToResponse(stickers, this.userCacheService, requestCache);
	}

	async getStickerUser(params: {
		userId: UserID;
		guildId: GuildID;
		stickerId: StickerID;
		requestCache: RequestCache;
	}): Promise<UserPartialResponse> {
		const {userId, guildId, stickerId, requestCache} = params;
		await this.contentHelpers.getGuildData({userId, guildId});
		const sticker = await this.guildRepository.getSticker(stickerId, guildId);
		if (!sticker) throw new UnknownGuildStickerError();
		const userPartial = await getCachedUserPartialResponse({
			userId: sticker.creatorId,
			userCacheService: this.userCacheService,
			requestCache,
		});
		return userPartial;
	}

	async createSticker(
		params: {
			user: User;
			guildId: GuildID;
			writeGuardToken?: GuildResourceWriteToken;
			name: string;
			description?: string | null;
			tags: Array<string>;
			image: string;
		},
		auditLogReason?: string | null,
	): Promise<GuildStickerResponse> {
		const {user, guildId, name, description, tags, image} = params;
		const stickerModCtx = {
			userId: user.id,
			guildId,
			channelId: null,
			messageId: null,
			surface: 'sticker' as const,
		};
		contentModerationService.scanText(name, stickerModCtx);
		contentModerationService.scanText(description, stickerModCtx);
		contentModerationService.scanText(tags.join(' '), stickerModCtx);
		const guildData = await this.contentHelpers.getGuildData({userId: user.id, guildId});
		await this.contentHelpers.checkCreateExpressionsPermission({userId: user.id, guildId});
		const guildFeatures = guildData.features;
		const {animated, imageBuffer} = await this.avatarService.processSticker({
			errorPath: 'image',
			base64Image: image,
			guildFeatures,
		});
		const stickerId = createStickerID(await this.snowflakeService.generate());
		return this.resourceWriteGuard.withGuildResourceWriteGuard(
			guildId,
			'sticker',
			async () => {
				const allStickers = await this.getAvailableStickers(user.id, guildId);
				await this.avatarService.uploadSticker({prefix: 'stickers', stickerId, imageBuffer});
				const sticker = await this.guildRepository.upsertSticker({
					guild_id: guildId,
					sticker_id: stickerId,
					name,
					description: description ?? null,
					animated,
					tags,
					creator_id: user.id,
					version: 1,
				});
				const updatedStickers = [...allStickers, sticker];
				await this.dispatchGuildStickersUpdate({guildId, stickers: updatedStickers});
				await this.contentHelpers.recordAuditLog({
					guildId,
					userId: user.id,
					action: AuditLogActionType.STICKER_CREATE,
					targetId: sticker.id,
					auditLogReason: auditLogReason ?? null,
					changes: this.contentHelpers.guildAuditLogService.computeChanges(
						null,
						this.contentHelpers.serializeStickerForAudit(sticker),
					),
				});
				return mapGuildStickerToResponse(sticker);
			},
			params.writeGuardToken,
		);
	}

	async cloneSticker(
		params: {
			user: User;
			guildId: GuildID;
			writeGuardToken?: GuildResourceWriteToken;
			sourceStickerId: StickerID;
		},
		auditLogReason?: string | null,
	): Promise<GuildStickerResponse> {
		const {user, guildId, sourceStickerId} = params;
		const sourceSticker = await this.guildRepository.getStickerById(sourceStickerId);
		if (!sourceSticker) throw new UnknownGuildStickerError();
		const sourceGuild = await this.guildRepository.findUnique(sourceSticker.guildId);
		if (!sourceGuild?.features.has(GuildFeatures.CLONE_STICKER_ENABLED)) {
			throw new MissingAccessError();
		}
		await this.contentHelpers.getGuildData({userId: user.id, guildId});
		await this.contentHelpers.checkCreateExpressionsPermission({userId: user.id, guildId});
		const stickerId = createStickerID(await this.snowflakeService.generate());
		return this.resourceWriteGuard.withGuildResourceWriteGuard(
			guildId,
			'sticker',
			async () => {
				const allStickers = await this.getAvailableStickers(user.id, guildId);
				await this.avatarService.cloneStickerImage({sourceStickerId, stickerId});
				const sticker = await this.guildRepository.upsertSticker({
					guild_id: guildId,
					sticker_id: stickerId,
					name: sourceSticker.name,
					description: sourceSticker.description,
					animated: sourceSticker.animated,
					tags: sourceSticker.tags,
					creator_id: user.id,
					version: 1,
				});
				const updatedStickers = [...allStickers, sticker];
				await this.dispatchGuildStickersUpdate({guildId, stickers: updatedStickers});
				await this.contentHelpers.recordAuditLog({
					guildId,
					userId: user.id,
					action: AuditLogActionType.STICKER_CREATE,
					targetId: sticker.id,
					auditLogReason: auditLogReason ?? null,
					changes: this.contentHelpers.guildAuditLogService.computeChanges(
						null,
						this.contentHelpers.serializeStickerForAudit(sticker),
					),
				});
				return mapGuildStickerToResponse(sticker);
			},
			params.writeGuardToken,
		);
	}

	async bulkCreateStickers(
		params: {
			user: User;
			guildId: GuildID;
			writeGuardToken?: GuildResourceWriteToken;
			stickers: Array<{
				name: string;
				description?: string | null;
				tags: Array<string>;
				image: string;
			}>;
		},
		auditLogReason?: string | null,
	): Promise<{
		success: Array<GuildStickerResponse>;
		failed: Array<{
			name: string;
			error: string;
		}>;
	}> {
		const {user, guildId, stickers} = params;
		const guildData = await this.contentHelpers.getGuildData({userId: user.id, guildId});
		await this.contentHelpers.checkCreateExpressionsPermission({userId: user.id, guildId});
		const success: Array<GuildStickerResponse> = [];
		const failed: Array<{index: number; name: string; error: string}> = [];
		const prepared: Array<{
			index: number;
			data: (typeof stickers)[number];
			id: StickerID;
			animated: boolean;
		}> = [];
		const preliminary = await this.getStickerCapacity(guildId);
		for (const [index, data] of stickers.entries()) {
			try {
				if (preliminary.count + prepared.length >= preliminary.maximum)
					throw new MaxGuildStickersStaticError(preliminary.maximum);
				const moderationContext = {
					userId: user.id,
					guildId,
					channelId: null,
					messageId: null,
					surface: 'sticker' as const,
				};
				contentModerationService.scanText(data.name, moderationContext);
				contentModerationService.scanText(data.description, moderationContext);
				contentModerationService.scanText(data.tags.join(' '), moderationContext);
				const media = await this.avatarService.processSticker({
					errorPath: `stickers[${index}].image`,
					base64Image: data.image,
					guildFeatures: guildData.features,
				});
				const id = createStickerID(await this.snowflakeService.generate());
				await this.avatarService.uploadSticker({
					prefix: 'stickers',
					stickerId: id,
					imageBuffer: media.imageBuffer,
				});
				prepared.push({index, data, id, animated: media.animated});
			} catch (error) {
				failed.push({index, name: data.name, error: this.getLocalizedBulkCreateError(error, user.locale)});
			}
		}
		const newStickers: Array<GuildSticker> = [];
		const uncommitted = new Set(prepared.map(({id}) => id));
		try {
			if (prepared.length > 0) {
				await this.contentHelpers.checkCreateExpressionsPermission({userId: user.id, guildId});
				await this.resourceWriteGuard.withGuildResourceWriteGuard(
					guildId,
					'sticker',
					async () => {
						const capacity = await this.getStickerCapacity(guildId);
						for (const {index, data, id, animated} of prepared) {
							try {
								if (capacity.count >= capacity.maximum) throw new MaxGuildStickersStaticError(capacity.maximum);
								// A timed-out write may still commit, so keep its asset.
								uncommitted.delete(id);
								capacity.count++;
								const sticker = await this.guildRepository.upsertSticker({
									guild_id: guildId,
									sticker_id: id,
									name: data.name,
									description: data.description ?? null,
									tags: data.tags,
									animated,
									creator_id: user.id,
									version: 1,
								});
								newStickers.push(sticker);
								success.push(mapGuildStickerToResponse(sticker));
							} catch (error) {
								failed.push({index, name: data.name, error: this.getLocalizedBulkCreateError(error, user.locale)});
							}
						}
					},
					params.writeGuardToken,
				);
			}
		} finally {
			await Promise.all([...uncommitted].map((id) => this.assetPurger.purgeSticker(id.toString())));
		}
		if (newStickers.length > 0) {
			const updatedStickers = await this.guildRepository.listStickers(guildId);
			await this.dispatchGuildStickersUpdate({guildId, stickers: updatedStickers});
		}
		await Promise.all(
			newStickers.map((sticker) =>
				this.contentHelpers.recordAuditLog({
					guildId,
					userId: user.id,
					action: AuditLogActionType.STICKER_CREATE,
					targetId: sticker.id,
					auditLogReason: auditLogReason ?? null,
					changes: this.contentHelpers.guildAuditLogService.computeChanges(
						null,
						this.contentHelpers.serializeStickerForAudit(sticker),
					),
				}),
			),
		);
		return {success, failed: failed.sort((a, b) => a.index - b.index).map(({name, error}) => ({name, error}))};
	}

	async updateSticker(
		params: {
			userId: UserID;
			guildId: GuildID;
			writeGuardToken?: GuildResourceWriteToken;
			stickerId: StickerID;
			name: string;
			description?: string | null;
			tags: Array<string>;
		},
		auditLogReason?: string | null,
	): Promise<GuildStickerResponse> {
		const {userId, guildId, stickerId, name, description, tags} = params;
		await this.contentHelpers.getGuildData({userId, guildId});
		const stickerModCtx = {
			userId,
			guildId,
			channelId: null,
			messageId: null,
			surface: 'sticker' as const,
		};
		contentModerationService.scanText(name, stickerModCtx);
		contentModerationService.scanText(description, stickerModCtx);
		contentModerationService.scanText(tags.join(' '), stickerModCtx);
		const allStickers = await this.guildRepository.listStickers(guildId);
		const sticker = allStickers.find((e) => e.id === stickerId);
		if (!sticker) throw new UnknownGuildStickerError();
		await this.contentHelpers.checkModifyExpressionPermission({userId, guildId, creatorId: sticker.creatorId});
		const previousSnapshot = this.contentHelpers.serializeStickerForAudit(sticker);
		const updatedSticker = await this.guildRepository.upsertSticker({
			...sticker.toRow(),
			name,
			description: description ?? null,
			tags,
		});
		const updatedStickers = allStickers.map((e) => (e.id === stickerId ? updatedSticker : e));
		await this.dispatchGuildStickersUpdate({guildId, stickers: updatedStickers});
		await this.contentHelpers.recordAuditLog({
			guildId,
			userId,
			action: AuditLogActionType.STICKER_UPDATE,
			targetId: stickerId,
			auditLogReason: auditLogReason ?? null,
			changes: this.contentHelpers.guildAuditLogService.computeChanges(
				previousSnapshot,
				this.contentHelpers.serializeStickerForAudit(updatedSticker),
			),
		});
		return mapGuildStickerToResponse(updatedSticker);
	}

	async deleteSticker(
		params: {
			userId: UserID;
			guildId: GuildID;
			writeGuardToken?: GuildResourceWriteToken;
			stickerId: StickerID;
			purge?: boolean;
		},
		auditLogReason?: string | null,
	): Promise<void> {
		const {userId, guildId, stickerId, purge = false} = params;
		const guildData = await this.contentHelpers.getGuildData({userId, guildId});
		if (purge && !guildData.features.includes(GuildFeatures.EXPRESSION_PURGE_ALLOWED)) {
			throw new MissingAccessError();
		}
		const allStickers = await this.guildRepository.listStickers(guildId);
		const sticker = allStickers.find((e) => e.id === stickerId);
		if (!sticker) throw new UnknownGuildStickerError();
		await this.contentHelpers.checkModifyExpressionPermission({userId, guildId, creatorId: sticker.creatorId});
		const previousSnapshot = this.contentHelpers.serializeStickerForAudit(sticker);
		await this.guildRepository.deleteSticker(guildId, stickerId);
		const updatedStickers = allStickers.filter((e) => e.id !== stickerId);
		await this.dispatchGuildStickersUpdate({guildId, stickers: updatedStickers});
		if (purge) {
			await this.assetPurger.purgeSticker(sticker.id.toString());
		}
		await this.contentHelpers.recordAuditLog({
			guildId,
			userId,
			action: AuditLogActionType.STICKER_DELETE,
			targetId: stickerId,
			auditLogReason: auditLogReason ?? null,
			changes: this.contentHelpers.guildAuditLogService.computeChanges(previousSnapshot, null),
		});
	}

	private async getStickerCapacity(guildId: GuildID): Promise<{count: number; maximum: number}> {
		const [guild] = await this.guildRepository.listGuilds([guildId]);
		if (!guild) throw new UnknownGuildError();
		const stickers = await this.guildRepository.listStickers(guildId);
		const maximum = guild.features.has(GuildFeatures.UNLIMITED_STICKERS)
			? MAX_GUILD_EXPRESSION_SLOTS_UNLIMITED
			: this.resolveGuildLimit('max_guild_stickers', MAX_GUILD_STICKERS, guild.features);
		return {count: stickers.length, maximum};
	}

	private async getAvailableStickers(userId: UserID, guildId: GuildID): Promise<Array<GuildSticker>> {
		await this.contentHelpers.checkCreateExpressionsPermission({userId, guildId});
		const [guild] = await this.guildRepository.listGuilds([guildId]);
		if (!guild) throw new UnknownGuildError();
		const allStickers = await this.guildRepository.listStickers(guildId);
		const maximum = guild.features.has(GuildFeatures.UNLIMITED_STICKERS)
			? MAX_GUILD_EXPRESSION_SLOTS_UNLIMITED
			: this.resolveGuildLimit('max_guild_stickers', MAX_GUILD_STICKERS, guild.features);
		if (allStickers.length >= maximum) throw new MaxGuildStickersStaticError(maximum);
		return allStickers;
	}

	private async dispatchGuildStickersUpdate(params: {guildId: GuildID; stickers: Array<GuildSticker>}): Promise<void> {
		const {guildId, stickers} = params;
		await this.gatewayService.dispatchGuild({
			guildId,
			event: 'GUILD_STICKERS_UPDATE',
			data: {stickers: stickers.map(mapGuildStickerToResponse)},
		});
	}
}
