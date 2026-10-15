// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {URL} from 'node:url';
import {getCameraCaptureDimensions} from '@app/features/voice/engine/v2/VoiceEngineV2AppCameraResolutionPresets';
import {parse} from '@babel/parser';
import {transformSync} from 'esbuild';
import {compareStructural, observable, reaction, runInAction} from 'mobx';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const source = readFileSync(new URL(/* @vite-ignore */ './MediaEngineFacade.ts', import.meta.url), 'utf8');
const declaration = parse(source, {sourceType: 'module', plugins: ['typescript']}).program.body.find(
	(node) => node.type === 'ClassDeclaration' && node.id?.name === 'MediaEngineFacade',
);
if (declaration?.type !== 'ClassDeclaration') throw new Error('MediaEngineFacade class not found');
const methods = declaration.body.body
	.filter(
		(node) =>
			node.type === 'ClassMethod' &&
			node.key.type === 'Identifier' &&
			['bindVideoQualitySync', 'startTracking', 'stopTracking'].includes(node.key.name),
	)
	.map((node) => source.slice(node.start!, node.end!));

interface Profile {
	maxHeight: number;
	maxFrameRate: number;
	profiles?: Array<{maxHeight: number; maxFrameRate: number}>;
}
interface Target {
	width: number;
	height: number;
	frameRate: number;
	contentHint: string;
}
function createRoom() {
	return {localParticipant: {isScreenShareEnabled: true, getTrackPublication: () => ({videoTrack: track})}};
}
type TestRoom = ReturnType<typeof createRoom>;
interface Owner {
	room: TestRoom;
	connected: boolean;
	reconnecting: boolean;
	startTracking(room?: TestRoom): void;
	stopTracking(): void;
}
let profile = observable.box<Profile>({maxHeight: 1080, maxFrameRate: 60});
let connectionVersion = observable.box(0);
let selfStream = observable.box(true);
let target: Target | null;
let track: object;
let queue: Array<() => Promise<boolean>>;
let delayQueue: boolean;
let owner: Owner;
const camera = vi.fn(async () => {});
const screen = vi.fn(async (_room: TestRoom, _options: object) => true);
const noop = () => {};
const deps = {
	reaction,
	compareStructural,
	logger: {warn: noop, info: noop},
	voiceEngineV2AppConnectionHostAdapter: {getMobxSnapshot: () => connectionVersion.get(), channelId: null},
	voiceEngineV2AppMediaExecutionAdapter: {refreshCameraQuality: camera},
	voiceEngineV2AppScreenShareExecutionAdapter: {updateActiveScreenShareSettings: screen},
	LocalVoiceState: {getSelfVideo: () => true, getSelfStream: () => selfStream.get()},
	VoiceSettings: {cameraResolution: 'high'},
	getCameraCaptureDimensions,
	getEffectiveVideoQualityProfile: () => profile.get(),
	Track: {Source: {ScreenShare: 'screen_share'}},
	ActiveScreenShareSource: {
		getTarget: () => target,
		setTarget: (value: Target | null) => {
			target = value;
		},
	},
	resolveActiveScreenShareTarget: () => ({
		width: (profile.get().maxHeight * 16) / 9,
		height: profile.get().maxHeight,
		frameRate: profile.get().maxFrameRate,
		contentHint: 'detail',
	}),
	scheduleConfiguredScreenShareMutation: (execute: () => Promise<boolean>) => {
		if (!delayQueue) return execute();
		queue.push(execute);
		return Promise.resolve(true);
	},
	startVoiceMediaGraphTimerScheduler: noop,
	VoiceEngineV2AppSubscriptionAdapter: {setRoom: noop, cleanup: noop},
	VoiceEngineV2AppPermissionAdapter: {initializeSubscriptions: noop, reset: noop},
	VoiceEngineV2AppRemoteSpeakingAdapter: {clear: noop},
	voiceEngineV2AppDebugEventSinkHostAdapter: {stop: noop},
	bindOutputDeviceSync: () => noop,
};
// Run the production tracking lifecycle bodies without starting devices, gateways, or unrelated timers.
const OwnerClass = new Function(
	...Object.keys(deps),
	transformSync(
		`return class {
		connected = true; reconnecting = false;
		statsHostAdapter = {setRoom() {}, startLatencyTracking() {}, startStatsTracking() {}, stopLatencyTracking() {}, stopStatsTracking() {}};
		constructor(room) {this.room = room;}
		bindAudioPreferencesSync() {return () => {};}
		startAfkTracking() {} stopAfkTracking() {}
		${methods.join('\n')}
	}`,
		{loader: 'ts'},
	).code,
)(...Object.values(deps)) as new (
	room: TestRoom,
) => Owner;

async function settle(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

beforeEach(() => {
	vi.resetAllMocks();
	camera.mockResolvedValue(undefined);
	screen.mockResolvedValue(true);
	profile = observable.box<Profile>({maxHeight: 1080, maxFrameRate: 60});
	connectionVersion = observable.box(0);
	selfStream = observable.box(true);
	target = {width: 1920, height: 1080, frameRate: 60, contentHint: 'detail'};
	track = {};
	queue = [];
	delayQueue = false;
	owner = new OwnerClass(createRoom());
});
afterEach(() => owner.stopTracking());

describe('video quality tracking lifecycle', () => {
	it('downgrades both streams and releases the reaction when tracking stops', async () => {
		owner.startTracking(owner.room);
		await settle();
		runInAction(() => profile.set({maxHeight: 720, maxFrameRate: 30}));
		await settle();
		expect(camera).toHaveBeenCalledTimes(2);
		expect(screen).toHaveBeenLastCalledWith(owner.room, {
			resolution: {width: 1280, height: 720, frameRate: 30},
			contentHint: 'detail',
		});
		owner.stopTracking();
		runInAction(() => profile.set({maxHeight: 1080, maxFrameRate: 60}));
		await settle();
		expect(camera).toHaveBeenCalledTimes(2);
	});
	it('replaces the old reaction on repeated tracking and refreshes after reconnect', async () => {
		owner.startTracking(owner.room);
		owner.startTracking(owner.room);
		await settle();
		camera.mockClear();
		owner.reconnecting = true;
		runInAction(() => connectionVersion.set(1));
		await settle();
		expect(camera).not.toHaveBeenCalled();
		owner.reconnecting = false;
		runInAction(() => connectionVersion.set(2));
		await settle();
		expect(camera).toHaveBeenCalledOnce();
	});
	it('does not refresh the camera when profile changes leave its capture dimensions unchanged', async () => {
		owner.startTracking(owner.room);
		await settle();
		runInAction(() =>
			profile.set({
				maxHeight: 1080,
				maxFrameRate: 60,
				profiles: [
					{maxHeight: 720, maxFrameRate: 60},
					{maxHeight: 1080, maxFrameRate: 30},
				],
			}),
		);
		await settle();
		expect(camera).toHaveBeenCalledTimes(1);
	});
	it('does not refresh the camera when a screen share starts', async () => {
		selfStream.set(false);
		owner.startTracking(owner.room);
		await settle();
		camera.mockClear();
		runInAction(() => selfStream.set(true));
		await settle();
		expect(camera).not.toHaveBeenCalled();
	});
	it('does not execute screen work queued before tracking stopped', async () => {
		delayQueue = true;
		owner.startTracking(owner.room);
		expect(queue).toHaveLength(1);
		owner.stopTracking();
		await queue[0]();
		expect(screen).not.toHaveBeenCalled();
	});
	it.each(['false', 'error'])('restores the accepted screen target after %s', async (result) => {
		const accepted = target;
		profile.set({maxHeight: 720, maxFrameRate: 30});
		if (result === 'false') screen.mockResolvedValueOnce(false);
		else screen.mockRejectedValueOnce(new Error('sender failed'));
		owner.startTracking(owner.room);
		await settle();
		expect(screen).toHaveBeenCalledOnce();
		expect(target).toEqual(accepted);
	});
	it('does not roll back the target of a replacement track after a late failure', async () => {
		let finish!: (result: boolean) => void;
		screen.mockReturnValueOnce(
			new Promise<boolean>((resolve) => {
				finish = resolve;
			}),
		);
		owner.startTracking(owner.room);
		expect(screen).toHaveBeenCalledOnce();
		track = {};
		const replacement = {width: 1280, height: 720, frameRate: 30, contentHint: 'motion'};
		target = replacement;
		finish(false);
		await settle();
		expect(target).toBe(replacement);
	});
});
