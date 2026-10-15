// SPDX-License-Identifier: AGPL-3.0-or-later

import {createChannelID, createGuildID, createUserID} from '@app/api/BrandedTypes';
import {getConfig} from '@app/api/Config';
import type {IChannelRepositoryAggregate} from '@app/api/channel/repositories/IChannelRepositoryAggregate';
import {AttachmentUploadTraceRepository} from '@app/api/channel/repositories/message/AttachmentUploadTraceRepository';
import {AttachmentUploadService} from '@app/api/channel/services/AttachmentUploadService';
import type {MessageInteractionService} from '@app/api/channel/services/MessageInteractionService';
import type {MessageService} from '@app/api/channel/services/MessageService';
import {createDefaultLimitConfig} from '@app/api/constants/LimitConfig';
import type {AttachmentUploadTraceByKeyRow} from '@app/api/database/types/AttachmentUploadTypes';
import type {ThreadViewer} from '@app/api/experiment/ChannelThreadsGate';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import type {IStorageService} from '@app/api/infrastructure/IStorageService';
import type {LimitConfigService} from '@app/api/limits/LimitConfigService';
import type {User} from '@app/api/models/User';
import type {IUserRepository} from '@app/api/user/IUserRepository';
import {ChannelTypes, Permissions} from '@fluxer/constants/src/ChannelConstants';
import {GuildFeatures} from '@fluxer/constants/src/GuildConstants';
import {PremiumFlags} from '@fluxer/constants/src/UserConstants';
import {FileSizeTooLargeError} from '@fluxer/errors/src/domains/core/FileSizeTooLargeError';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {MissingPermissionsError} from '@fluxer/errors/src/domains/core/MissingPermissionsError';
import {ServiceUnavailableError} from '@fluxer/errors/src/HttpErrors';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const USER_ID = createUserID(101n);
const CHANNEL_ID = createChannelID(201n);
const GUILD_ID = createGuildID(301n);
const UPLOAD_KEY = 'pending-upload';
const UPLOAD_ID = 'multipart-upload';
const BASE_LIMIT = 25 * 1024 * 1024;
const BOT_LIMIT = 50 * 1024 * 1024;
const PREMIUM_LIMIT = 500 * 1024 * 1024;

function createFixture({tier = 3, bot = false, premium = false, dm = false} = {}) {
	const features = tier ? [`BOOST_LEVEL_${tier}`] : [];
	const channel = {id: CHANNEL_ID, guildId: dm ? null : GUILD_ID, type: dm ? ChannelTypes.DM : ChannelTypes.GUILD_TEXT};
	const guild = dm ? null : {id: GUILD_ID.toString(), features};
	const user = {
		id: USER_ID,
		isBot: bot,
		traits: new Set<string>(),
		premiumFlags: premium ? PremiumFlags.ENABLED_OVERRIDE : 0,
		premiumType: 0,
	} as User;
	const checkPermission = vi.fn().mockResolvedValue(undefined);
	const getChannelAuthenticated = vi.fn().mockResolvedValue({channel, guild, checkPermission, member: null});
	const getGuildData = vi.fn().mockResolvedValue(guild);
	const storage = {
		uploadObject: vi.fn().mockResolvedValue(undefined),
		getPresignedUploadURL: vi.fn().mockResolvedValue('https://storage.invalid/upload'),
		createMultipartUpload: vi.fn().mockResolvedValue({uploadId: UPLOAD_ID}),
		getPresignedUploadPartURL: vi.fn().mockResolvedValue('https://storage.invalid/part'),
		listParts: vi
			.fn<IStorageService['listParts']>()
			.mockResolvedValue([{partNumber: 1, etag: 'etag', size: 100_000_000}]),
		completeMultipartUpload: vi.fn().mockResolvedValue(undefined),
		abortMultipartUpload: vi.fn().mockResolvedValue(undefined),
	};
	const traces = new AttachmentUploadTraceRepository();
	const pending: AttachmentUploadTraceByKeyRow = {
		upload_key: UPLOAD_KEY,
		user_id: USER_ID,
		channel_id: CHANNEL_ID,
		attachment_id: null,
		filename: 'file.bin',
		content_type: 'application/octet-stream',
		upload_mode: 'presigned_multipart',
		request_ip: '127.0.0.1',
		requested_at: new Date('2026-01-01T00:00:00Z'),
		completion_ip: null,
		completed_at: null,
		created_at: new Date('2026-01-01T00:00:00Z'),
		updated_at: new Date('2026-01-01T00:00:00Z'),
	};
	vi.spyOn(traces, 'getByUploadKey').mockImplementation(async () => pending);
	const recordRequestedUpload = vi.spyOn(traces, 'recordRequestedUpload').mockResolvedValue(pending);
	const markUploadCompleted = vi.spyOn(traces, 'markUploadCompleted').mockResolvedValue(pending);
	const service = new AttachmentUploadService(
		{channelData: {findUnique: async () => channel}} as unknown as IChannelRepositoryAggregate,
		{findUnique: async () => user} as unknown as IUserRepository,
		storage as unknown as IStorageService,
		traces,
		{addUrls: async () => {}},
		{authService: {getChannelAuthenticated}} as unknown as MessageInteractionService,
		{} as MessageService,
		{getConfigSnapshot: () => createDefaultLimitConfig({selfHosted: false})} as LimitConfigService,
		{getGuildData} as unknown as IGatewayService,
	);
	const viewer: ThreadViewer = {kind: 'user', userId: USER_ID, bot, capable: true};
	const params = {userId: USER_ID, viewer, channelId: CHANNEL_ID, clientIp: ''};
	const presign = (size: number) =>
		service.requestPresignedAttachmentUploadUrls({
			...params,
			attachments: [{id: 0, filename: 'file.bin', file_size: size, content_type: 'application/octet-stream'}],
		});
	const complete = () =>
		service.completeMultipartAttachmentUploads({
			...params,
			uploads: [{upload_filename: UPLOAD_KEY, upload_id: UPLOAD_ID}],
		});
	const form = (size: number, actor: 'member' | 'webhook' = 'member') => {
		// The File contract supplies its byte count without allocating a large test payload.
		const file = {size, arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(0))} as unknown as File;
		return service.uploadFormDataAttachments({
			...params,
			actor,
			files: [{file, index: 0}],
			attachmentMetadata: [{id: 0, filename: 'file.bin'}],
		});
	};
	return {
		presign,
		complete,
		form,
		storage,
		pending,
		features,
		checkPermission,
		getGuildData,
		recordRequestedUpload,
		markUploadCompleted,
	};
}

describe('Guild attachment upload limits', () => {
	let presignedEnabled: boolean;
	beforeEach(() => {
		presignedEnabled = getConfig().presignedAttachmentUploadsEnabled;
		getConfig().presignedAttachmentUploadsEnabled = true;
	});
	afterEach(() => {
		getConfig().presignedAttachmentUploadsEnabled = presignedEnabled;
		vi.restoreAllMocks();
	});

	it.each([
		{tier: 2, limit: 50_000_000},
		{tier: 3, limit: 100_000_000},
		{tier: 3, premium: true, limit: PREMIUM_LIMIT},
		{tier: 3, bot: true, limit: 100_000_000},
		{tier: 2, bot: true, limit: BOT_LIMIT},
		{tier: 0, bot: true, dm: true, limit: BOT_LIMIT},
		{tier: 0, dm: true, limit: BASE_LIMIT},
	])('presigns the exact target limit and rejects one byte over: %j', async ({limit, ...options}) => {
		const fixture = createFixture(options);
		await expect(fixture.presign(limit)).resolves.toHaveLength(1);
		fixture.storage.createMultipartUpload.mockClear();
		fixture.storage.getPresignedUploadURL.mockClear();
		await expect(fixture.presign(limit + 1)).rejects.toBeInstanceOf(FileSizeTooLargeError);
		expect(fixture.storage.createMultipartUpload).not.toHaveBeenCalled();
		expect(fixture.storage.getPresignedUploadURL).not.toHaveBeenCalled();
	});

	it.each(['member', 'webhook'] as const)('checks form bytes against the target guild for %s', async (actor) => {
		const fixture = createFixture({bot: true});
		await expect(fixture.form(100_000_000, actor)).resolves.toHaveLength(1);
		fixture.storage.uploadObject.mockClear();
		await expect(fixture.form(100_000_001, actor)).rejects.toBeInstanceOf(FileSizeTooLargeError);
		expect(fixture.storage.uploadObject).not.toHaveBeenCalled();
		expect(fixture.recordRequestedUpload).toHaveBeenCalledWith(
			expect.objectContaining({userId: USER_ID, channelId: CHANNEL_ID}),
		);
		if (actor === 'webhook') {
			expect(fixture.getGuildData).toHaveBeenCalledWith(expect.objectContaining({guildId: GUILD_ID}));
		}
	});

	it('checks attach permission before giving a bot presigned URLs', async () => {
		const fixture = createFixture({bot: true});
		fixture.checkPermission.mockRejectedValue(new MissingPermissionsError());
		await expect(fixture.presign(100_000_000)).rejects.toBeInstanceOf(MissingPermissionsError);
		expect(fixture.checkPermission).toHaveBeenCalledWith(Permissions.SEND_MESSAGES | Permissions.ATTACH_FILES);
		expect(fixture.recordRequestedUpload).not.toHaveBeenCalled();
	});

	it('completes a bot upload at the real S3 byte limit', async () => {
		const fixture = createFixture({bot: true});
		await expect(fixture.complete()).resolves.toEqual([{upload_filename: UPLOAD_KEY}]);
		expect(fixture.storage.completeMultipartUpload).toHaveBeenCalledOnce();
	});

	it('aborts when actual uploaded parts exceed the target guild limit', async () => {
		const fixture = createFixture();
		fixture.storage.listParts.mockResolvedValue([{partNumber: 1, etag: 'etag', size: 100_000_001}]);
		await expect(fixture.complete()).rejects.toBeInstanceOf(FileSizeTooLargeError);
		expect(fixture.storage.abortMultipartUpload).toHaveBeenCalledOnce();
		expect(fixture.storage.completeMultipartUpload).not.toHaveBeenCalled();
		expect(fixture.markUploadCompleted).not.toHaveBeenCalled();
	});

	it('uses current guild features when completing an earlier presigned upload', async () => {
		const fixture = createFixture();
		await fixture.presign(100_000_000);
		fixture.features.splice(0, 1, GuildFeatures.BOOST_LEVEL_2);
		await expect(fixture.complete()).rejects.toBeInstanceOf(FileSizeTooLargeError);
		expect(fixture.storage.abortMultipartUpload).toHaveBeenCalledOnce();
		expect(fixture.storage.completeMultipartUpload).not.toHaveBeenCalled();
	});

	it.each(['owner', 'channel', 'bound'] as const)(
		'rejects a pending upload with mismatched %s before storage access',
		async (mismatch) => {
			const fixture = createFixture();
			if (mismatch === 'owner') fixture.pending.user_id = 999n;
			if (mismatch === 'channel') fixture.pending.channel_id = 999n;
			if (mismatch === 'bound') fixture.pending.attachment_id = 999n;
			await expect(fixture.complete()).rejects.toBeInstanceOf(InputValidationError);
			expect(fixture.storage.listParts).not.toHaveBeenCalled();
			expect(fixture.storage.completeMultipartUpload).not.toHaveBeenCalled();
		},
	);

	it.each([undefined, Number.NaN, -1])('aborts when storage cannot establish the part byte count: %s', async (size) => {
		const fixture = createFixture();
		fixture.storage.listParts.mockResolvedValue([{partNumber: 1, etag: 'etag', size}]);
		await expect(fixture.complete()).rejects.toBeInstanceOf(ServiceUnavailableError);
		expect(fixture.storage.abortMultipartUpload).toHaveBeenCalledOnce();
		expect(fixture.storage.completeMultipartUpload).not.toHaveBeenCalled();
		expect(fixture.markUploadCompleted).not.toHaveBeenCalled();
	});

	it.each(['listParts', 'completeMultipartUpload'] as const)(
		'preserves a pending upload on transient storage failure: %s',
		async (operation) => {
			const fixture = createFixture();
			fixture.storage[operation].mockRejectedValue(new Error('storage unavailable'));
			await expect(fixture.complete()).rejects.toBeInstanceOf(ServiceUnavailableError);
			expect(fixture.storage.abortMultipartUpload).not.toHaveBeenCalled();
			expect(fixture.markUploadCompleted).not.toHaveBeenCalled();
			fixture.storage[operation].mockReset();
			fixture.storage.listParts.mockResolvedValue([{partNumber: 1, etag: 'etag', size: 100_000_000}]);
			fixture.storage.completeMultipartUpload.mockResolvedValue(undefined);
			await expect(fixture.complete()).resolves.toEqual([{upload_filename: UPLOAD_KEY}]);
		},
	);

	it('aborts when no uploaded parts can be finalized', async () => {
		const fixture = createFixture();
		fixture.storage.listParts.mockResolvedValue([]);
		await expect(fixture.complete()).rejects.toBeInstanceOf(InputValidationError);
		expect(fixture.storage.abortMultipartUpload).toHaveBeenCalledOnce();
		expect(fixture.storage.completeMultipartUpload).not.toHaveBeenCalled();
	});
});
