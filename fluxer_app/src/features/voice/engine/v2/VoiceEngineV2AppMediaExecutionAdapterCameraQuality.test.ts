// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {URL} from 'node:url';
import {getCameraCaptureDimensions} from '@app/features/voice/engine/v2/VoiceEngineV2AppCameraResolutionPresets';
import {parse} from '@babel/parser';
import {transformSync} from 'esbuild';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const source = readFileSync(
	new URL(/* @vite-ignore */ './VoiceEngineV2AppMediaExecutionAdapter.tsx', import.meta.url),
	'utf8',
);
const declaration = parse(source, {sourceType: 'module', plugins: ['typescript', 'jsx']})
	.program.body.map((node) => (node.type === 'ExportNamedDeclaration' ? node.declaration : node))
	.find((node) => node?.type === 'ClassDeclaration' && node.id?.name === 'VoiceEngineV2AppMediaExecutionAdapter');
if (declaration?.type !== 'ClassDeclaration') throw new Error('Media execution adapter class not found');
const method = declaration.body.body.find(
	(node) => node.type === 'ClassMethod' && node.key.type === 'Identifier' && node.key.name === 'refreshCameraQuality',
);
if (!method) throw new Error('Camera quality refresh method not found');

let profile = {maxHeight: 1080, maxFrameRate: 60};
let constraints: MediaTrackConstraints;
const clearProcessor = vi.fn(async () => {});
const installProcessor = vi.fn(async () => {});
const applyConstraints = vi.fn(
	async (_track: object, dimensions: {width: number; height: number; frameRate: number}) => {
		constraints = {
			width: {ideal: dimensions.width},
			height: {ideal: dimensions.height},
			frameRate: {ideal: dimensions.frameRate},
		};
	},
);
const sourceTrack = {getConstraints: () => constraints};
const track = {mediaStream: {getVideoTracks: () => [sourceTrack]}, mediaStreamTrack: {getConstraints: () => ({})}};
const room = {localParticipant: {isCameraEnabled: true}};
let activeRoom: typeof room | null = room;
const deps = {
	getLocalCameraPublications: () => [{track}],
	getCameraCaptureDimensions,
	VoiceSettings: {cameraResolution: 'high'},
	getEffectiveVideoQualityProfile: () => profile,
	clearCameraVideoProcessor: clearProcessor,
	updateLocalParticipantFromRoom: vi.fn(),
};
// Exercise the production queue and epoch guards without acquiring devices or starting other media owners.
const Adapter = new Function(
	...Object.keys(deps),
	transformSync(
		`return class {
			microphoneSessionEpoch = 0; cameraCaptureRefreshQueue = Promise.resolve();
			getActiveRoom() {return this.room();}
			constructor(room, applyConstraints, installProcessor) {
				this.room = room; this.applyCameraEncodingConstraints = applyConstraints;
				this.applyBackgroundToCamera = installProcessor;
			}
			async applyCameraEncodingBitrate() {}
			${source.slice(method.start!, method.end!)}
		}`,
		{loader: 'ts'},
	).code,
)(...Object.values(deps)) as new (
	getRoom: () => typeof activeRoom,
	apply: typeof applyConstraints,
	install: typeof installProcessor,
) => {refreshCameraQuality(room: typeof activeRoom): Promise<void>; microphoneSessionEpoch: number};

beforeEach(() => {
	vi.clearAllMocks();
	profile = {maxHeight: 1080, maxFrameRate: 60};
	constraints = {width: 1920, height: 1080, frameRate: 30};
	activeRoom = room;
});

describe('camera quality resource lifecycle', () => {
	it.each(['numeric', 'ideal', 'exact'])(
		'keeps the processor on an unchanged %s capture target after reconnect',
		async (kind) => {
			if (kind !== 'numeric') constraints = {width: {[kind]: 1920}, height: {[kind]: 1080}, frameRate: {[kind]: 30}};
			const adapter = new Adapter(() => activeRoom, applyConstraints, installProcessor);
			await adapter.refreshCameraQuality(room);
			await adapter.refreshCameraQuality(room);
			expect(clearProcessor).not.toHaveBeenCalled();
			expect(installProcessor).not.toHaveBeenCalled();
			expect(applyConstraints).not.toHaveBeenCalled();
		},
	);
	it('updates a downgraded capture once and keeps the replacement processor on repeated refresh', async () => {
		const adapter = new Adapter(() => activeRoom, applyConstraints, installProcessor);
		profile = {maxHeight: 720, maxFrameRate: 30};
		await adapter.refreshCameraQuality(room);
		await adapter.refreshCameraQuality(room);
		expect(clearProcessor).toHaveBeenCalledOnce();
		expect(installProcessor).toHaveBeenCalledOnce();
		expect(applyConstraints).toHaveBeenCalledWith(track, {width: 1280, height: 720, frameRate: 30});
	});
	it('does not install a processor when the media session ends while the old processor is removed', async () => {
		profile = {maxHeight: 720, maxFrameRate: 30};
		const adapter = new Adapter(() => activeRoom, applyConstraints, installProcessor);
		clearProcessor.mockImplementationOnce(async () => {
			adapter.microphoneSessionEpoch += 1;
		});
		await adapter.refreshCameraQuality(room);
		expect(installProcessor).not.toHaveBeenCalled();
		expect(applyConstraints).not.toHaveBeenCalled();
	});
});
