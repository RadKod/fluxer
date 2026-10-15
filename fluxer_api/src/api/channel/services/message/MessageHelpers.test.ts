// SPDX-License-Identifier: AGPL-3.0-or-later

import {createAttachmentID, createChannelID, createMessageID, createUserID} from '@app/api/BrandedTypes';
import {Config} from '@app/api/Config';
import {
	createMessageSnapshotsForForward,
	EMBED_MEDIA_OWNED_ATTACHMENT_FLAG,
	purgeMessageAttachments,
} from '@app/api/channel/services/message/MessageHelpers';
import {createDefaultLimitConfig} from '@app/api/constants/LimitConfig';
import type {MessageEmbed} from '@app/api/database/types/MessageTypes';
import {EMPTY_USER_ROW} from '@app/api/database/types/UserTypes';
import type {IPurgeQueue} from '@app/api/infrastructure/CachePurgeQueue';
import type {ISnowflakeService} from '@app/api/infrastructure/ISnowflakeService';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import type {LimitConfigService} from '@app/api/limits/LimitConfigService';
import {Message} from '@app/api/models/Message';
import {MessageSnapshot} from '@app/api/models/MessageSnapshot';
import {User} from '@app/api/models/User';
import {MessageTypes} from '@fluxer/constants/src/ChannelConstants';
import {PremiumFlags} from '@fluxer/constants/src/UserConstants';
import {FileSizeTooLargeError} from '@fluxer/errors/src/domains/core/FileSizeTooLargeError';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {describe, expect, it, vi} from 'vitest';

const CHANNEL_ID = createChannelID(10n);
const ATTACHMENT_KEY = 'attachments/10/200/ação.png';
const OTHER_MESSAGE_ATTACHMENT_KEY = 'attachments/11/300/photo.jpg';

function imageEmbed(key: string, flags = 0): MessageEmbed {
	return {
		type: 'image',
		title: null,
		description: null,
		url: null,
		timestamp: null,
		color: null,
		author: null,
		provider: null,
		thumbnail: null,
		image: {
			url: `${Config.endpoints.media}/${key}`,
			width: 16,
			height: 16,
			description: null,
			content_type: 'image/png',
			content_hash: null,
			placeholder: null,
			flags,
			duration: null,
		},
		video: null,
		footer: null,
		fields: null,
		nsfw: null,
	};
}

function makeMessageWithMedia(
	embeds: Array<MessageEmbed> = [imageEmbed(ATTACHMENT_KEY), imageEmbed(OTHER_MESSAGE_ATTACHMENT_KEY)],
): Message {
	return new Message({
		channel_id: CHANNEL_ID,
		bucket: 0,
		message_id: createMessageID(100n),
		author_id: createUserID(3n),
		type: MessageTypes.DEFAULT,
		webhook_id: null,
		webhook_name: null,
		webhook_avatar_hash: null,
		content: '',
		edited_timestamp: null,
		pinned_timestamp: null,
		flags: 0,
		mention_everyone: false,
		mention_users: null,
		mention_roles: null,
		mention_channels: null,
		attachments: [
			{
				attachment_id: createAttachmentID(200n),
				filename: 'ação.png',
				size: 1024n,
				title: null,
				description: null,
				width: 16,
				height: 16,
				content_type: 'image/png',
				content_hash: null,
				placeholder: null,
				flags: 0,
				duration: null,
				nsfw: null,
				waveform: null,
			},
		],
		embeds,
		sticker_items: null,
		message_reference: null,
		message_snapshots: null,
		call: null,
		has_reaction: null,
		version: 1,
	});
}

describe('purgeMessageAttachments', () => {
	it('queues each stored media URL of a deleted message once and leaves media of other messages alone', async () => {
		const deletedObjects: Array<string> = [];
		const queuedUrls: Array<string> = [];
		const storageService = {
			deleteObject: async (bucket: string, key: string) => {
				deletedObjects.push(`${bucket}/${key}`);
			},
		} as unknown as IStorageService;
		const purgeQueue: IPurgeQueue = {
			addUrls: async (urls) => {
				queuedUrls.push(...urls);
			},
		};

		await purgeMessageAttachments(makeMessageWithMedia(), storageService, purgeQueue);

		expect(deletedObjects).toEqual([`${Config.s3.buckets.cdn}/${ATTACHMENT_KEY}`]);
		expect(queuedUrls).toEqual([`${Config.endpoints.media}/${ATTACHMENT_KEY}`]);
	});

	it('purges embed files the message owns and leaves marked files under other channels alone', async () => {
		const deletedObjects: Array<string> = [];
		const storageService = {
			deleteObject: async (_bucket: string, key: string) => {
				deletedObjects.push(key);
			},
		} as unknown as IStorageService;
		const purgeQueue: IPurgeQueue = {addUrls: async () => {}};
		const ownedEmbedKey = 'attachments/10/201/embed.png';

		await purgeMessageAttachments(
			makeMessageWithMedia([
				imageEmbed(ownedEmbedKey, EMBED_MEDIA_OWNED_ATTACHMENT_FLAG),
				imageEmbed(OTHER_MESSAGE_ATTACHMENT_KEY, EMBED_MEDIA_OWNED_ATTACHMENT_FLAG),
				imageEmbed('attachments/10/202/unmarked.png'),
			]),
			storageService,
			purgeQueue,
		);

		expect(deletedObjects).toEqual([ATTACHMENT_KEY, ownedEmbedKey]);
	});
});

describe('forward attachment limits', () => {
	const limits = {getConfigSnapshot: () => createDefaultLimitConfig({selfHosted: false})} as LimitConfigService;
	const snowflakes = {generate: async () => 300n} as ISnowflakeService;
	const regular = new User({...EMPTY_USER_ROW, user_id: createUserID(1n), version: 1});
	const premium = new User({...regular.toRow(), premium_flags: PremiumFlags.ENABLED_OVERRIDE});
	const bot = new User({...regular.toRow(), bot: true});

	function forward(
		size: number,
		features: Array<string> | null,
		user = regular,
		snapshot = false,
		declaredSize = size,
	) {
		const row = makeMessageWithMedia([]).toRow();
		row.attachments![0].size = BigInt(declaredSize);
		if (snapshot) {
			row.message_snapshots = [
				new MessageSnapshot({
					content: '',
					timestamp: new Date(),
					edited_timestamp: null,
					mention_users: null,
					mention_roles: null,
					mention_channels: null,
					attachments: row.attachments,
					embeds: null,
					sticker_items: null,
					type: MessageTypes.DEFAULT,
					flags: 0,
				}).toMessageSnapshot(),
			];
			row.attachments = null;
		}
		const copyObject = vi.fn();
		const storage = {
			copyObject,
			getObjectMetadata: vi.fn().mockResolvedValue({contentLength: size}),
		} as unknown as IStorageService;
		const result = createMessageSnapshotsForForward(
			new Message(row),
			user,
			createChannelID(20n),
			storage,
			snowflakes,
			limits,
			undefined,
			features,
		);
		return {result, copyObject};
	}

	it.each([false, true])('validates every file before any copy, normal attachment=%s', async (normalAttachment) => {
		const embeds = [imageEmbed('attachments/10/202/large.png', EMBED_MEDIA_OWNED_ATTACHMENT_FLAG)];
		if (!normalAttachment)
			embeds.unshift(imageEmbed('attachments/10/201/small.png', EMBED_MEDIA_OWNED_ATTACHMENT_FLAG));
		const row = makeMessageWithMedia(embeds).toRow();
		if (!normalAttachment) row.attachments = null;
		const copyObject = vi.fn();
		const storage = {
			copyObject,
			getObjectMetadata: vi.fn(async (_bucket: string, key: string) => ({
				contentLength: key.endsWith('large.png') ? 80_000_000 : 20 * 1024 * 1024,
			})),
		} as unknown as IStorageService;
		await expect(
			createMessageSnapshotsForForward(
				new Message(row),
				regular,
				createChannelID(20n),
				storage,
				snowflakes,
				limits,
				undefined,
				null,
			),
		).rejects.toThrow(FileSizeTooLargeError);
		expect(copyObject).not.toHaveBeenCalled();
	});

	it.each([false, true])('uses destination entitlement for forward, snapshot=%s', async (snapshot) => {
		for (const [feature, max] of [
			['BOOST_LEVEL_2', 50_000_000],
			['BOOST_LEVEL_3', 100_000_000],
		] as const) {
			const accepted = forward(max, [feature], regular, snapshot);
			expect((await accepted.result)[0].attachments[0].size).toBe(BigInt(max));
			const rejected = forward(max + 1, [feature], regular, snapshot);
			await expect(rejected.result).rejects.toThrow(FileSizeTooLargeError);
			expect(rejected.copyObject).not.toHaveBeenCalled();
		}
	});

	it.each([null, []])('rejects 80MB in DM or unboosted destination without copying', async (features) => {
		const {result, copyObject} = forward(80_000_000, features);
		await expect(result).rejects.toThrow(FileSizeTooLargeError);
		expect(copyObject).not.toHaveBeenCalled();
	});

	it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])(
		'rejects invalid storage size %s before copying',
		async (size) => {
			const {result, copyObject} = forward(size, ['BOOST_LEVEL_3'], regular, false, 1);
			await expect(result).rejects.toThrow(InputValidationError);
			expect(copyObject).not.toHaveBeenCalled();
		},
	);

	it('rejects forged source metadata using storage HEAD before copying', async () => {
		const {result, copyObject} = forward(80_000_000, null, regular, false, 1);
		await expect(result).rejects.toThrow(FileSizeTooLargeError);
		expect(copyObject).not.toHaveBeenCalled();
	});

	it('preserves Premium 500MiB and bot 50MiB/guild maximum', async () => {
		await expect(forward(500 * 1024 * 1024, ['BOOST_LEVEL_3'], premium).result).resolves.toHaveLength(1);
		await expect(forward(50 * 1024 * 1024, null, bot).result).resolves.toHaveLength(1);
		await expect(forward(100_000_000, ['BOOST_LEVEL_3'], bot).result).resolves.toHaveLength(1);
		const {result, copyObject} = forward(50 * 1024 * 1024 + 1, null, bot);
		await expect(result).rejects.toThrow(FileSizeTooLargeError);
		expect(copyObject).not.toHaveBeenCalled();
	});
});
