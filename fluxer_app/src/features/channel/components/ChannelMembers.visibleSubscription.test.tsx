// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
import type React from 'react';
import {act, createElement} from 'react';
import {createRoot} from 'react-dom/client';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const ONLINE = Array.from({length: 30}, (_, index) => (index === 1 ? 'me' : `u${index + 1}`));
const OFFLINE = Array.from({length: 10}, (_, index) => `o${index + 1}`);

const state = vi.hoisted(() => ({
	gameEnabled: true,
	offline: new Set<string>(),
	onScroll: null as ((event: unknown) => void) | null,
	viewport: {scrollTop: 0, offsetHeight: 252},
}));
const subscription = vi.hoisted(() => ({setVisibleMembers: vi.fn(), touchMember: vi.fn()}));
const passThrough = ({children}: {children?: React.ReactNode}) => children ?? null;
const nothing = () => null;

vi.mock('@lingui/core/macro', () => ({msg: (descriptor: unknown) => descriptor}));
vi.mock('@lingui/react/macro', () => ({
	useLingui: () => ({i18n: {_: (descriptor: {message: string}) => descriptor.message, locale: 'en'}}),
}));
vi.mock('@lingui/react', () => ({useLingui: () => ({})}));
vi.mock('@app/features/accessibility/state/Accessibility', () => ({default: {zoomLevel: 1}}));
vi.mock('@app/features/app/components/layout/OutlineFrame', () => ({OutlineFrame: passThrough}));
vi.mock('@app/features/app/components/skeleton/SkeletonLayoutMemory', () => ({
	getRememberedSkeletonMemberGroups: () => [],
	reportSkeletonMemberLayout: () => {},
	SKELETON_UNMEASURED_WIDTH_PX: -1,
	SkeletonMemberSurfaceKind: {GUILD: 'guild', GUILD_VOICE: 'voice', GROUP_DM: 'group_dm'},
}));
vi.mock('@app/features/app/hooks/useSkeletonLayoutMemoryCapture', () => ({useSkeletonLayoutReport: () => {}}));
vi.mock('@app/features/auth/state/Authentication', () => ({default: {currentUserId: 'me'}}));
vi.mock('@app/features/channel/components/CompactMemberCustomStatus', () => ({
	hasVisibleCompactMemberCustomStatus: () => false,
}));
vi.mock('@app/features/channel/components/MemberListContainer', () => ({
	MemberListContainer: ({
		children,
		scrollerRef,
		onScroll,
	}: {
		children?: React.ReactNode;
		scrollerRef?: {current: unknown};
		onScroll?: (event: unknown) => void;
	}) => {
		if (scrollerRef) scrollerRef.current = {readViewportMetrics: () => state.viewport};
		state.onScroll = onScroll ?? null;
		return children ?? null;
	},
}));
vi.mock('@app/features/channel/components/MemberListItem', () => ({MemberListItem: nothing}));
vi.mock('@app/features/channel/components/MemberListSkeleton', () => ({
	MemberListSkeleton: nothing,
	MemberListSkeletonRow: nothing,
	MemberListSkeletonVariant: {GUILD: 'guild'},
}));
vi.mock('@app/features/channel/components/shared/MemberListUnavailableFallback', () => ({
	MemberListUnavailableFallback: nothing,
}));
vi.mock('@app/features/i18n/utils/CommonMessageDescriptors', () => ({
	OFFLINE_DESCRIPTOR: {message: 'Offline'},
	ONLINE_DESCRIPTOR: {message: 'Online'},
}));
vi.mock('@app/features/i18n/utils/IntlCache', () => ({getCachedNumberFormat: () => ({format: String})}));
vi.mock('@app/features/member/hooks/useMemberListSubscription', () => ({
	useMemberListSubscription: () => ({subscribe: () => {}}),
}));
vi.mock('@app/features/member/hooks/useMemberListPresence', () => ({
	resolveMemberListPresence: ({userId}: {userId: string}) => (state.offline.has(userId) ? 'offline' : 'online'),
}));
vi.mock('@app/features/member/state/MemberListViewportStateMachine', () => ({
	resolveMemberListViewportModel: ({requestedRanges}: {requestedRanges: unknown}) => ({
		isInitialLoading: false,
		renderRanges: requestedRanges,
	}),
}));
vi.mock('@app/features/member/state/MemberSidebar', () => {
	const items = new Map<number, {type: 'member'; data: {userId: string; member: object}}>();
	ONLINE.forEach((userId, index) => items.set(index + 1, {type: 'member', data: {userId, member: {}}}));
	OFFLINE.forEach((userId, index) => items.set(index + 32, {type: 'member', data: {userId, member: {}}}));
	const list = {
		hasReceivedInitialPayload: true,
		memberCount: 40,
		groups: [
			{id: 'online', count: ONLINE.length},
			{id: 'offline', count: OFFLINE.length},
		],
		items,
		subscribedRanges: [],
	};
	return {
		default: {
			getList: () => list,
			getListIdentityKey: () => 'g:ch',
			materializeItemMember: (_guildId: string, item: {data: {userId: string}}) => ({
				user: {id: item.data.userId},
				nick: null,
				getColorString: () => undefined,
			}),
		},
	};
});
vi.mock('@app/features/member/utils/MemberListUtils', () => ({}));
vi.mock('@app/features/permissions/utils/PermissionUtils', () => ({can: () => true}));
vi.mock('@app/features/presence/state/Presence', () => ({default: {getStatus: () => 'online'}}));
vi.mock('@app/features/presence/state/MemberPresenceSubscription', () => ({default: subscription}));
vi.mock('@app/features/game_activity/state/GameActivityStore', () => ({
	default: {
		get enabled() {
			return state.gameEnabled;
		},
	},
}));
vi.mock('@app/features/ui/action_menu/RoleContextMenu', () => ({
	openRoleContextMenu: () => {},
	openRoleContextMenuForElement: () => {},
}));
vi.mock('@app/features/ui/utils/AppZoomUtils', () => ({getAppRemScale: () => 1}));
vi.mock('@app/features/user/state/Users', () => ({default: {getUser: () => null}}));
vi.mock('@app/features/user/utils/NicknameUtils', () => ({
	getNickname: () => 'name',
	formatNicknameForStreamerMode: (nick: string) => nick,
}));

const {ChannelMembers} = await import('@app/features/channel/components/ChannelMembers');

const guild = {id: 'g', disabledOperations: 0, getRole: () => null, isOwner: () => false};
const channel = {id: 'ch', type: ChannelTypes.GUILD_TEXT, toJSON: () => ({})};
const frames: Array<FrameRequestCallback> = [];
const flushFrames = () =>
	act(() => {
		for (const callback of frames.splice(0)) callback(0);
	});
const lastVisible = () => subscription.setVisibleMembers.mock.calls.at(-1);
const nonEmptyCalls = () => subscription.setVisibleMembers.mock.calls.filter(([, ids]) => ids.length > 0);

describe('ChannelMembers visible row subscription', () => {
	let container: HTMLDivElement;
	let root: ReturnType<typeof createRoot>;
	beforeEach(() => {
		(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true;
		frames.length = 0;
		vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
		subscription.setVisibleMembers.mockClear();
		subscription.touchMember.mockClear();
		state.gameEnabled = true;
		state.offline = new Set(['u4', ...OFFLINE]);
		state.viewport = {scrollTop: 0, offsetHeight: 252};
		container = document.createElement('div');
		document.body.append(container);
		root = createRoot(container);
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	const render = () => {
		act(() => root.render(createElement(ChannelMembers, {guild: guild as never, channel: channel as never})));
		flushFrames();
	};

	it('subscribes only the on-screen, non-offline members other than self, in one batch', () => {
		render();

		expect(lastVisible()).toEqual(['g', ['u1', 'u3', 'u5', 'u6']]);
		for (const [, ids] of nonEmptyCalls()) {
			expect(ids).not.toContain('u7');
			expect(ids).not.toContain('me');
		}
		expect(subscription.touchMember).not.toHaveBeenCalled();
	});

	it('follows scrolling and skips the offline group', () => {
		render();
		const offlineHeaderTop = 32 + 30 * 44;
		act(() => state.onScroll?.({currentTarget: {scrollTop: offlineHeaderTop - 88, clientHeight: 252}}));
		flushFrames();

		expect(lastVisible()).toEqual(['g', ['u29', 'u30']]);
	});

	it('subscribes nothing while game activity is off', () => {
		state.gameEnabled = false;
		render();

		expect(nonEmptyCalls()).toEqual([]);
	});

	it('clears the visible set when the list unmounts', () => {
		render();
		act(() => root.unmount());

		expect(lastVisible()).toEqual(['g', []]);
		root = createRoot(container);
	});
});
