// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import type {Profile} from '@app/features/user/models/Profile';
import type {User} from '@app/features/user/models/User';
import type {ProfileDisplayContext} from '@app/features/user/utils/ProfileDisplayUtils';
import {act, createElement, type ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const passThrough = ({children}: {children?: ReactNode}) => children;
const layout = vi.hoisted(() => ({mobile: false}));

vi.mock('@lingui/core/macro', () => ({msg: (descriptor: unknown) => descriptor}));
vi.mock('@lingui/react/macro', () => ({
	useLingui: () => ({i18n: {_: (descriptor: {message: string}) => descriptor.message}}),
}));
vi.mock('@app/features/app/hooks/useAnimatedImageUrl', () => ({
	useAnimatedImageUrl: () => ({hoverRef: () => {}, imageUrl: null, showGifIndicator: false}),
}));
vi.mock('@app/features/channel/components/embeds/media/GifIndicator', () => ({GifIndicator: () => null}));
vi.mock('@app/features/ui/action_menu/items/UserImageMenuItems', () => ({
	getUserMenuAvatarUrl: () => null,
	getUserMenuBannerUrl: () => null,
	UserImageMenuItems: () => null,
}));
vi.mock('@app/features/ui/commands/ContextMenuCommands', () => ({openFromEvent: vi.fn(), openForElement: vi.fn()}));
vi.mock('@app/features/ui/components/StatusAwareAvatar', () => ({StatusAwareAvatar: () => null}));
vi.mock('@app/features/ui/focus_ring/FocusRing', () => ({default: passThrough}));
vi.mock('@app/features/ui/state/MobileLayout', () => ({
	default: {
		get enabled() {
			return layout.mobile;
		},
	},
}));
vi.mock('@app/features/cosmetics/state/UltraLayouts', () => ({
	default: {frontFor: () => ({}), layoutFor: () => null},
}));

const {ProfileMediaHeader} = await import('@app/features/user/components/modals/user_profile_modal/ProfileMediaHeader');

const plainUser = {id: '1', avatarDecoration: null, avatarUltra: null} as unknown as User;
const ultraUser = {id: '2', avatarDecoration: null, avatarUltra: {item_id: '7'}} as unknown as User;

describe('ProfileMediaHeader on the profile page', () => {
	let container: HTMLDivElement;
	let root: ReturnType<typeof createRoot>;

	beforeEach(() => {
		(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true;
		layout.mobile = false;
		vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({width: 600} as DOMRect);
		container = document.createElement('div');
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	const clearance = (user: User) => {
		act(() =>
			root.render(
				createElement(ProfileMediaHeader, {
					user,
					profile: {} as Profile,
					profileContext: {} as ProfileDisplayContext,
					bannerColor: '#000',
					bannerUrl: null,
					avatarUrl: null,
					renderActionButtons: () => null,
					identity: createElement('i'),
				}),
			),
		);
		const header = container.querySelector<HTMLElement>(
			'[data-flx="user.user-profile-modal.profile-media-header.div--3"]',
		)!;
		return {
			width: header.style.getPropertyValue('--profile-avatar-clearance-width'),
			height: header.style.getPropertyValue('--profile-avatar-clearance-height'),
		};
	};

	it('renders the action slot after the identity when both are provided', () => {
		act(() =>
			root.render(
				createElement(ProfileMediaHeader, {
					user: plainUser,
					profile: {} as Profile,
					profileContext: {} as ProfileDisplayContext,
					bannerColor: '#000',
					bannerUrl: null,
					avatarUrl: null,
					identity: createElement('i', {'data-part': 'identity'}),
					renderActionButtons: () => createElement('b', {'data-part': 'actions'}),
				}),
			),
		);
		const actions = container.querySelector('[data-flx="user.user-profile-modal.profile-media-header.div--5"]');
		expect(actions).not.toBeNull();
		expect(actions?.querySelector('b[data-part="actions"]')).not.toBeNull();
		expect(container.querySelector('[data-part="identity"]')?.nextElementSibling).toBe(actions);
	});

	it('keeps the name block under the avatar for an ultra user: the wings overlay it and reserve no space', () => {
		const plain = clearance(plainUser);
		expect(plain.height).toBe('max(0px, calc(64.8px - 1rem * var(--profile-modal-scale)))');
		expect(clearance(ultraUser)).toEqual(plain);
	});

	it('the name block keeps the plain width for an ultra user: the wings reserve no width either', () => {
		clearance(ultraUser);
		const header = container.querySelector<HTMLElement>(
			'[data-flx="user.user-profile-modal.profile-media-header.div--3"]',
		)!;
		expect(header.style.getPropertyValue('--profile-identity-min-width')).toBe('');
	});

	it('leaves the phone layout as it was: the name block still clears the wings there', () => {
		layout.mobile = true;
		expect(clearance(ultraUser).height).toBe(
			'max(0px, calc(208.10824417872874px - 1rem * var(--profile-modal-scale)))',
		);
	});
});
