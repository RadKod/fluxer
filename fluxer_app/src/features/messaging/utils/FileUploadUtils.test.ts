// SPDX-License-Identifier: AGPL-3.0-or-later

import {convertTextToFile, handleFileUpload} from '@app/features/messaging/utils/FileUploadUtils';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
	limit: vi.fn<(channelId: string) => number>(),
	addFiles: vi.fn(),
	startUploads: vi.fn(),
}));
vi.mock('@app/features/messaging/utils/AttachmentUtils', () => ({getMaxAttachmentFileSize: mocks.limit}));
vi.mock('@app/features/messaging/upload/CloudUpload', () => ({CloudUpload: {addFiles: mocks.addFiles}}));
vi.mock('@app/features/messaging/state/MessageQueue', () => ({
	default: {startTextareaAttachmentUploads: mocks.startUploads},
}));

function sizedFile(size: number): File {
	const file = new File(['x'], 'attachment.bin');
	Object.defineProperty(file, 'size', {value: size});
	return file;
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.limit.mockImplementation((channelId) => {
		if (channelId === 's2') return 50_000_000;
		if (channelId === 's3') return 100_000_000;
		return 25 * 1024 * 1024;
	});
	mocks.addFiles.mockResolvedValue([{id: 'upload'}]);
});

describe('file upload target limits', () => {
	it.each([
		['s2', 50_000_000],
		['s3', 100_000_000],
	] as const)('accepts the exact %s boundary', async (channelId, limit) => {
		const file = sizedFile(limit);
		expect(await handleFileUpload(channelId, [file], 0, 10)).toEqual({success: true});
		expect(mocks.addFiles).toHaveBeenCalledWith(channelId, [file]);
		expect(mocks.startUploads).toHaveBeenCalledWith(channelId, [{id: 'upload'}]);
	});

	it.each([
		['s2', 50_000_000],
		['s3', 100_000_000],
	] as const)('rejects one byte above %s before creating uploads', async (channelId, limit) => {
		expect(await handleFileUpload(channelId, [sizedFile(limit + 1)], 0, 10)).toEqual({
			success: false,
			error: 'file_size_too_large',
			oversizedFileCount: 1,
		});
		expect(mocks.addFiles).not.toHaveBeenCalled();
		expect(mocks.startUploads).not.toHaveBeenCalled();
	});

	it('uses the destination channel rather than an edit attachment key', async () => {
		const file = sizedFile(100_000_000);
		expect(await handleFileUpload('s3', [file], 0, 10, 'edit:message')).toEqual({success: true});
		expect(mocks.limit).toHaveBeenCalledWith('s3');
		expect(mocks.addFiles).toHaveBeenCalledWith('edit:message', [file]);
		expect(mocks.startUploads).not.toHaveBeenCalled();
	});

	it('keeps text conversion bound to the target and measures UTF-8 bytes', async () => {
		mocks.limit.mockImplementation((channelId) => (channelId === 'target' ? 4 : 1));
		expect(await convertTextToFile('target', 'éé', 0, 10)).toEqual({success: true});
		const file = mocks.addFiles.mock.calls[0][1][0] as File;
		expect(file.name).toBe('message.txt');
		expect(file.size).toBe(4);
		mocks.addFiles.mockClear();
		expect(await convertTextToFile('target', 'ééx', 0, 10)).toEqual({
			success: false,
			error: 'file_size_too_large',
			oversizedFileCount: 1,
		});
		expect(mocks.addFiles).not.toHaveBeenCalled();
	});

	it('preserves empty-file and attachment-count guards', async () => {
		expect(await handleFileUpload('s3', [], 0, 10)).toEqual({success: false, error: 'no_files'});
		expect(await handleFileUpload('s3', [sizedFile(1)], 10, 10)).toEqual({
			success: false,
			error: 'too_many_attachments',
		});
		expect(await convertTextToFile('s3', '  ', 0, 10)).toEqual({success: false, error: 'empty_text'});
		expect(mocks.addFiles).not.toHaveBeenCalled();
	});
});
