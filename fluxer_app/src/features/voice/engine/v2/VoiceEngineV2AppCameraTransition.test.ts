// SPDX-License-Identifier: AGPL-3.0-or-later

import {runCameraTransition} from '@app/features/voice/engine/v2/VoiceEngineV2AppCameraTransition';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const h = vi.hoisted(() => ({
	permission: vi.fn(async () => 'granted'),
	state: vi.fn(),
	granted: vi.fn(),
	denied: vi.fn(),
	modal: vi.fn(),
	sound: vi.fn(),
}));
vi.mock('@app/features/notification/utils/SoundUtils', () => ({SoundType: {CameraOn: 'on', CameraOff: 'off'}}));
vi.mock('@app/features/ui/commands/SoundCommands', () => ({playSound: h.sound}));
vi.mock('@app/features/permissions/system/commands/MacPermissionsModalCommands', () => ({
	handleMediaPermissionBlocked: h.modal,
}));
vi.mock('@app/features/permissions/system/state/MediaPermission', () => ({
	default: {updateCameraPermissionGranted: h.granted, markCameraExplicitlyDenied: h.denied},
}));
vi.mock('@app/features/voice/engine/v2/VoiceEngineV2AppMediaStateAdapter', () => ({
	default: {applyCameraState: h.state},
}));
vi.mock('@app/features/voice/engine/voice_screen_share_manager/NativePermissionGate', () => ({
	ensureNativeMediaPermission: h.permission,
}));
vi.mock('@app/features/voice/engine/v2/VoiceEngineV2AppAdapterAssertions', () => ({
	isPermissionDeniedError: (error: Error) => error.name === 'NotAllowedError',
}));

beforeEach(() => {
	vi.resetAllMocks();
	h.permission.mockResolvedValue('granted');
});

describe('camera transition session ownership', () => {
	it.each(['permission', 'publish', 'rejection'] as const)('ignores stale completion during %s', async (phase) => {
		let current = true;
		h.permission.mockImplementationOnce(async () => {
			if (phase === 'permission') current = false;
			return 'granted';
		});
		const publish = vi.fn(async () => {
			current = false;
			if (phase === 'rejection') throw Object.assign(new Error('denied'), {name: 'NotAllowedError'});
		});
		const success = vi.fn();
		const denied = vi.fn();
		const failure = vi.fn();
		await expect(
			runCameraTransition({
				enabled: true,
				sendUpdate: true,
				isCurrent: () => current,
				publish,
				readActualEnabled: () => true,
				onSuccessSettled: success,
				onPermissionDenied: denied,
				onFailure: failure,
				rethrowOnFailure: true,
			}),
		).resolves.toBe('failed');
		expect(publish).toHaveBeenCalledTimes(phase === 'permission' ? 0 : 1);
		for (const effect of [h.state, h.granted, h.denied, h.modal, h.sound, success, denied, failure]) {
			expect(effect).not.toHaveBeenCalled();
		}
	});

	it('keeps successful transitions without a session callback working', async () => {
		const publish = vi.fn(async () => {});
		await expect(
			runCameraTransition({
				enabled: true,
				sendUpdate: true,
				publish,
				readActualEnabled: () => true,
				onSuccessSettled: null,
				onPermissionDenied: null,
				onFailure: null,
				rethrowOnFailure: false,
			}),
		).resolves.toBe('applied');
		expect(h.state).toHaveBeenCalledWith(true, {forceSync: true, sendUpdate: true});
		expect(h.granted).toHaveBeenCalledOnce();
		expect(h.sound).toHaveBeenCalledWith('on');
	});
});
