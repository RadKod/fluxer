// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	createAttachmentID,
	createChannelID,
	createGuildID,
	createMemeID,
	createMessageID,
	createUserID,
} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import type {AttachmentToProcess} from '@app/api/channel/AttachmentDTOs';
import {MessageEmbedAttachmentResolver} from '@app/api/channel/services/message/MessageEmbedAttachmentResolver';
import {EMBED_MEDIA_OWNED_ATTACHMENT_FLAG} from '@app/api/channel/services/message/MessageHelpers';
import {MessageOperationsHelpers} from '@app/api/channel/services/message/MessageOperationsHelpers';
import {MessagePersistenceService} from '@app/api/channel/services/message/MessagePersistenceService';
import {createDefaultLimitConfig} from '@app/api/constants/LimitConfig';
import * as Cassandra from '@app/api/database/CassandraQueryExecution';
import type {GuildRow} from '@app/api/database/types/GuildTypes';
import type {MessageAttachment, MessageEmbed, MessageRow} from '@app/api/database/types/MessageTypes';
import {EMPTY_USER_ROW} from '@app/api/database/types/UserTypes';
import {GuildRepository} from '@app/api/guild/repositories/GuildRepository';
import type {IGuildRepositoryAggregate} from '@app/api/guild/repositories/IGuildRepositoryAggregate';
import {createRequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import type {Channel} from '@app/api/models/Channel';
import type {FavoriteMeme} from '@app/api/models/FavoriteMeme';
import {Guild} from '@app/api/models/Guild';
import {Message} from '@app/api/models/Message';
import {MessageSnapshot} from '@app/api/models/MessageSnapshot';
import {User} from '@app/api/models/User';
import {MessageFlags} from '@fluxer/constants/src/ChannelConstants';
import {FileSizeTooLargeError} from '@fluxer/errors/src/domains/core/FileSizeTooLargeError';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {describe, expect, it, vi} from 'vitest';

const user = {id: createUserID(1n)} as User;
const pendingAttachment: AttachmentToProcess = {
	id: 0,
	filename: 'file.bin',
	upload_filename: 'pending/file.bin',
	file_size: 80_000_000,
	content_type: 'application/octet-stream',
	title: null,
	description: null,
	flags: 0,
};
function setup(size: number | null, owner = user.id, declaredSize = 1n) {
	const favorite = {
		id: createMemeID(3n),
		userId: owner,
		storageKey: 'attachments/1/3/favorite.gif',
		filename: 'favorite.gif',
		contentType: 'image/gif',
		size: declaredSize,
		placeholder: 'placeholder',
	} as FavoriteMeme;
	const findById = vi.fn().mockResolvedValue(favorite);
	const copyObject = vi.fn();
	const updatePlaceholder = vi.fn();
	const getObjectMetadata = vi.fn().mockResolvedValue(size === null ? null : {contentLength: size});
	const helpers = new MessageOperationsHelpers({
		channelRepository: {} as never,
		cacheService: {} as never,
		storageService: {copyObject, getObjectMetadata} as never,
		snowflakeService: {generate: async () => 9n} as never,
		favoriteMemeRepository: {findById, updatePlaceholder} as never,
		mediaService: {} as never,
	});
	return {
		copyObject,
		getObjectMetadata,
		updatePlaceholder,
		findById,
		send: (maxFileSize: number) =>
			helpers.processFavoriteMeme({
				user,
				channelId: createChannelID(20n),
				favoriteMemeId: 3n,
				maxFileSize,
			}),
	};
}

describe('favorite attachment destination limits', () => {
	it('rejects an 80MB S3 favorite in an unboosted or DM destination', async () => {
		const fixture = setup(80_000_000);
		await expect(fixture.send(25 * 1024 * 1024)).rejects.toThrow(FileSizeTooLargeError);
		expect(fixture.copyObject).not.toHaveBeenCalled();
	});

	it('rejects a missing favorite without reading storage', async () => {
		const fixture = setup(1);
		fixture.findById.mockResolvedValue(null);
		await expect(fixture.send(100_000_000)).rejects.toThrow(InputValidationError);
		expect(fixture.getObjectMetadata).not.toHaveBeenCalled();
		expect(fixture.copyObject).not.toHaveBeenCalled();
	});

	it.each([25 * 1024 * 1024, 50_000_000, 100_000_000, 500 * 1024 * 1024])(
		'accepts exact %i byte boundary and persists actual size',
		async (max) => {
			const fixture = setup(max);
			expect((await fixture.send(max)).size).toBe(BigInt(max));
			expect(fixture.copyObject).toHaveBeenCalledOnce();
			expect(fixture.getObjectMetadata).toHaveBeenCalledOnce();
		},
	);

	it.each([25 * 1024 * 1024, 50_000_000, 100_000_000])(
		'rejects forged metadata at %i + 1 before copying',
		async (max) => {
			const fixture = setup(max + 1);
			await expect(fixture.send(max)).rejects.toThrow(FileSizeTooLargeError);
			expect(fixture.copyObject).not.toHaveBeenCalled();
			expect(fixture.updatePlaceholder).not.toHaveBeenCalled();
		},
	);

	it.each([undefined, null, '1', Number.NaN, -1])('rejects unknown or invalid HEAD size %s', async (contentLength) => {
		const fixture = setup(1);
		fixture.getObjectMetadata.mockResolvedValue({contentLength});
		await expect(fixture.send(100_000_000)).rejects.toThrow(InputValidationError);
		expect(fixture.copyObject).not.toHaveBeenCalled();
	});

	it('rejects missing source without copying', async () => {
		const fixture = setup(null);
		await expect(fixture.send(100_000_000)).rejects.toThrow(InputValidationError);
		expect(fixture.copyObject).not.toHaveBeenCalled();
	});

	it('checks favorite ownership before reading or copying storage', async () => {
		const fixture = setup(1, createUserID(2n));
		await expect(fixture.send(100_000_000)).rejects.toThrow(InputValidationError);
		expect(fixture.getObjectMetadata).not.toHaveBeenCalled();
		expect(fixture.copyObject).not.toHaveBeenCalled();
	});
});

function persistenceFixture(guildRepository?: IGuildRepositoryAggregate) {
	const author = new User({...EMPTY_USER_ROW, user_id: user.id, version: 1});
	const channel = {id: createChannelID(20n), guildId: createGuildID(30n), isThread: () => false} as Channel;
	const guild = {id: '30', features: ['BOOST_LEVEL_3']} as GuildResponse;
	let currentFeatures = ['BOOST_LEVEL_3'];
	const attachment = {
		attachment_id: createAttachmentID(9n),
		filename: 'file.bin',
		size: 80_000_000n,
	} as MessageAttachment;
	const oldMessage = new Message({
		channel_id: channel.id,
		message_id: createMessageID(100n),
		bucket: 0,
		author_id: author.id,
		type: 0,
		version: 1,
		content: 'old',
		attachments: [{...attachment, attachment_id: createAttachmentID(8n)}],
	} as MessageRow);
	const upsertMessage = vi.fn(async (row: MessageRow) => new Message(row));
	const deleteObject = vi.fn();
	const computeAttachments = vi.fn(async () => ({attachments: [attachment], hasVirusDetected: false}));
	const getInitialEmbeds = vi.fn(async () => ({embeds: [], hasUncachedUrls: false}));
	const getObjectMetadata = vi.fn(async () => ({contentLength: 80_000_000}));
	const service = Object.assign(Object.create(MessagePersistenceService.prototype), {
		channelRepository: {messages: {upsertMessage}},
		userRepository: {findUnique: async () => author},
		guildRepository: guildRepository ?? {
			findUnique: async () => ({features: currentFeatures}),
			listGuilds: async () => [{features: currentFeatures}],
		},
		limitConfigService: {getConfigSnapshot: () => createDefaultLimitConfig({selfHosted: false})},
		contentService: {
			isNSFWContentAllowed: () => true,
			sanitizeCustomEmojis: async ({content}: {content: string}) => content,
		},
		embedService: {getInitialEmbeds},
		embedAttachmentResolver: new MessageEmbedAttachmentResolver(),
		attachmentService: {computeAttachments},
		storageService: {getObjectMetadata, deleteObject},
		attachmentUploadTraceRepository: {getPendingUpload: async () => ({})},
		runPostPersistenceOperations: async () => () => Promise.resolve(),
	}) as MessagePersistenceService;
	const create = (extra: Partial<Parameters<MessagePersistenceService['createMessage']>[0]> = {}) =>
		service.createMessage({
			messageId: oldMessage.id,
			channelId: channel.id,
			guildId: channel.guildId,
			channel,
			guild,
			user: author,
			content: null,
			type: 0,
			flags: 0,
			processedAttachments: [attachment],
			processedStickerItems: [],
			...extra,
		});
	const update = (data: Parameters<MessagePersistenceService['updateMessage']>[0]['data']) =>
		service.updateMessage({
			message: oldMessage,
			messageId: oldMessage.id,
			channel,
			guild,
			data,
			attachmentUploadUserId: author.id,
		});
	return {
		create,
		update,
		deleteObject,
		upsertMessage,
		computeAttachments,
		getInitialEmbeds,
		getObjectMetadata,
		downgrade: () => {
			currentFeatures = [];
		},
	};
}

describe('message persistence attachment entitlement', () => {
	it.each(['create', 'update'] as const)(
		'rejects %s after downgrade with a stale request prefetch',
		async (operation) => {
			const guildId = createGuildID(30n);
			const cache = createRequestCache();
			cache.guilds.set(guildId, new Guild({guild_id: guildId, features: new Set(['BOOST_LEVEL_3'])} as GuildRow));
			const read = vi
				.spyOn(Cassandra, 'fetchMany')
				.mockResolvedValue([{guild_id: guildId, features: new Set<string>()}]);
			try {
				const fixture = persistenceFixture(new GuildRepository(cache));
				const result = operation === 'create' ? fixture.create() : fixture.update({attachments: [pendingAttachment]});
				await expect(result).rejects.toThrow(FileSizeTooLargeError);
				expect(fixture.upsertMessage).not.toHaveBeenCalled();
				expect(fixture.deleteObject.mock.calls).toEqual([[Config.s3.buckets.cdn, 'attachments/20/9/file.bin']]);
				expect(read).toHaveBeenCalledOnce();
			} finally {
				read.mockRestore();
			}
		},
	);

	it('preserves crosspost copies that reference existing source media', async () => {
		const fixture = persistenceFixture();
		fixture.downgrade();
		await expect(fixture.create({flags: MessageFlags.IS_CROSSPOST})).resolves.toBeDefined();
		expect(fixture.upsertMessage).toHaveBeenCalledOnce();
	});

	it('rejects a favorite or forwarded file after the target loses its entitlement before writing', async () => {
		const fixture = persistenceFixture();
		fixture.getInitialEmbeds.mockImplementationOnce(async () => {
			fixture.downgrade();
			return {embeds: [], hasUncachedUrls: false};
		});
		await expect(fixture.create()).rejects.toThrow(FileSizeTooLargeError);
		expect(fixture.deleteObject.mock.calls).toEqual([[Config.s3.buckets.cdn, 'attachments/20/9/file.bin']]);
		expect(fixture.upsertMessage).not.toHaveBeenCalled();
		expect(fixture.getObjectMetadata).not.toHaveBeenCalled();
	});

	it('checks upload HEAD before processing a webhook attachment', async () => {
		const fixture = persistenceFixture();
		fixture.getObjectMetadata.mockResolvedValue({contentLength: 100_000_001});
		await expect(
			fixture.create({
				user: undefined,
				processedAttachments: undefined,
				attachmentUploadUserId: user.id,
				attachments: [pendingAttachment],
			}),
		).rejects.toThrow(FileSizeTooLargeError);
		expect(fixture.computeAttachments).not.toHaveBeenCalled();
		expect(fixture.upsertMessage).not.toHaveBeenCalled();
	});

	it('rechecks new edited attachments before writing and cleans only the new copy', async () => {
		const fixture = persistenceFixture();
		fixture.getInitialEmbeds.mockImplementationOnce(async () => {
			fixture.downgrade();
			return {embeds: [], hasUncachedUrls: false};
		});
		await expect(
			fixture.update({
				content: 'new',
				attachments: [pendingAttachment],
			}),
		).rejects.toThrow(FileSizeTooLargeError);
		expect(fixture.upsertMessage).not.toHaveBeenCalled();
	});

	it('cleans a rejected new copy without deleting existing attachments', async () => {
		const fixture = persistenceFixture();
		fixture.getInitialEmbeds.mockImplementationOnce(async () => {
			fixture.downgrade();
			return {embeds: [], hasUncachedUrls: false};
		});
		await expect(
			fixture.update({
				content: 'new',
				attachments: [{id: 8n, flags: 0}, pendingAttachment],
			}),
		).rejects.toThrow(FileSizeTooLargeError);
		expect(fixture.deleteObject.mock.calls).toEqual([[Config.s3.buckets.cdn, 'attachments/20/9/file.bin']]);
		expect(fixture.getObjectMetadata).toHaveBeenCalledExactlyOnceWith(
			Config.s3.buckets.uploads,
			pendingAttachment.upload_filename,
		);
	});

	it('rechecks and cleans owned embedded media in a forwarded snapshot', async () => {
		const fixture = persistenceFixture();
		fixture.downgrade();
		const snapshot = new MessageSnapshot({
			content: null,
			timestamp: new Date(),
			edited_timestamp: null,
			mention_users: null,
			mention_roles: null,
			mention_channels: null,
			attachments: null,
			sticker_items: null,
			type: 0,
			flags: 0,
			embeds: [
				{
					type: 'image',
					image: {url: `${Config.endpoints.media}/attachments/20/9/file.bin`, flags: EMBED_MEDIA_OWNED_ATTACHMENT_FLAG},
				} as MessageEmbed,
			],
		});
		await expect(fixture.create({processedAttachments: undefined, messageSnapshots: [snapshot]})).rejects.toThrow(
			FileSizeTooLargeError,
		);
		expect(fixture.upsertMessage).not.toHaveBeenCalled();
		expect(fixture.deleteObject.mock.calls).toEqual([[Config.s3.buckets.cdn, 'attachments/20/9/file.bin']]);
	});

	it('allows editing text and retaining an old oversized attachment after downgrade', async () => {
		const fixture = persistenceFixture();
		fixture.downgrade();
		await expect(fixture.update({content: 'new', attachments: [{id: 8n, flags: 0}]})).resolves.toBeDefined();
		expect(fixture.upsertMessage).toHaveBeenCalledOnce();
		expect(fixture.getObjectMetadata).not.toHaveBeenCalled();
	});
});
