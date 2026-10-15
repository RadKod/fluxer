// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later

import {Routes} from '@app/app/Routes';
import {runtimeSnapshotFromDiscovery} from '@app/features/app/state/InstanceSnapshotStore';
import RuntimeConfig from '@app/features/app/state/RuntimeConfig';
import * as RouterUtils from '@app/features/navigation/utils/RouterUtils';
import {createRouter} from '@app/features/platform/components/router/RouterCore';
import {createMemoryHistory} from '@app/features/platform/components/router/RouterHistory';
import type {Router} from '@app/features/platform/components/router/RouterTypes';
import {instanceDiscoveryFixture} from '@app/features/platform/state/__fixtures__/RuntimeBootstrapFixture';
import {parseInstanceDiscoveryDocument} from '@fluxer/instance_bootstrap/src/Discovery';
import {configure} from 'mobx';
import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';

const session = vi.hoisted(() => ({
	initialized: false,
	authenticated: false,
	ready: Promise.resolve(),
}));
const none = vi.hoisted(() => () => null);

vi.mock('@lingui/core/macro', () => ({msg: (descriptor: unknown) => descriptor}));
vi.mock('@lingui/react/macro', () => ({
	Trans: ({children}: {children: unknown}) => children,
	useLingui: () => ({i18n: {locale: 'en-US', _: (descriptor: {message: string}) => descriptor.message}}),
}));
vi.mock('@app/app/router/components/RootComponent', () => ({RootComponent: none}));
vi.mock('@app/app/router/components/GuildChannelRouter', () => ({GuildChannelRouter: none}));
vi.mock('@app/features/app/components/AppNotificationBadge', () => ({AppBadge: none}));
vi.mock('@app/features/app/components/layout/AppLayout', () => ({AppLayout: none}));
vi.mock('@app/features/app/components/layout/DiscoveryLayout', () => ({DiscoveryLayout: none}));
vi.mock('@app/features/app/components/layout/FavoritesLayout', () => ({FavoritesLayout: none}));
vi.mock('@app/features/app/components/layout/GuildsLayout', () => ({GuildsLayout: none}));
vi.mock('@app/features/app/components/pages/NotFoundPage', () => ({NotFoundPage: none}));
vi.mock('@app/features/auth/state/Authentication', () => ({
	default: {
		get isAuthenticated() {
			return session.authenticated;
		},
	},
}));
vi.mock('@app/features/auth/flow/auth_login_core/useDesktopHandoffFlow', () => ({isHandoffRequest: vi.fn()}));
vi.mock('@app/features/channel/components/ChannelIndexPage', () => ({ChannelIndexPage: none}));
vi.mock('@app/features/channel/components/ChannelLayout', () => ({ChannelLayout: none}));
vi.mock('@app/features/channel/components/direct_message/DirectMessageLayout', () => ({DMLayout: none}));
vi.mock('@app/features/channel/state/Channels', () => ({default: {}}));
vi.mock('@app/features/messaging/utils/MessagingUrlUtils', () => ({
	marketingUrl: (path: string) => path,
	setPathQueryParams: (path: string) => path,
}));
vi.mock('@app/features/navigation/state/SelectedChannel', () => ({default: {}}));
vi.mock('@app/features/navigation/utils/RouterUtils', () => ({replaceWith: vi.fn()}));
vi.mock('@app/features/platform/components/router/RouterReact', () => ({useParams: () => ({})}));
vi.mock('@app/features/platform/state/AuthSession', () => ({
	default: {
		get isInitialized() {
			return session.initialized;
		},
		initialize: () => session.ready,
	},
}));
vi.mock('@app/features/ui/state/MobileLayout', () => ({default: {}}));
vi.mock('@app/features/accessibility/state/Accessibility', () => ({default: {showFavorites: false}}));
vi.mock('@app/features/guild/state/GuildList', () => ({default: {guilds: []}}));
vi.mock('@app/features/gateway/transport/GatewayConnection', () => ({default: {}}));
vi.mock('@app/features/threads/state/ThreadGuilds', () => ({default: {}}));

const {appRouteTree} = await import('@app/app/router/routes/AppRoutes');
const {appRoute} = await import('@app/app/router/routes/RootRoutes');

const guardedPages = [
	[Routes.PREMIUM, Routes.ME],
	[Routes.SHOP, Routes.ME],
	[Routes.FEED_PREMIUM, Routes.FEED],
	[Routes.FEED_SHOP, Routes.FEED],
	[Routes.PLUTONIUM, Routes.ME],
] as const;

function openCold(path: string): Router {
	window.history.replaceState(null, '', path);
	return createRouter({
		routes: [...appRouteTree.build(), ...appRoute.build()],
		history: createMemoryHistory(new URL(path, window.location.origin).href),
	});
}

function activateInstance(features: {self_hosted: boolean; gift_codes_enabled: boolean}): void {
	const discovery = instanceDiscoveryFixture('https://micup.test/api');
	RuntimeConfig.applySnapshot(
		runtimeSnapshotFromDiscovery(
			parseInstanceDiscoveryDocument({
				...discovery,
				features: {...discovery.features, ...features, premium_trial_days: 7},
			}),
		),
	);
}

// The app boots with mobx error boundaries off, so a guard that throws inside a computed leaves it broken for
// every later reader.
beforeAll(() => {
	configure({disableErrorBoundaries: true});
});

afterAll(() => {
	configure({disableErrorBoundaries: false});
});

afterEach(() => {
	vi.mocked(RouterUtils.replaceWith).mockClear();
});

describe('a cold load of a guarded page', () => {
	it('waits for the instance runtime instead of reading it in the initial guard run', async () => {
		session.initialized = false;
		session.authenticated = false;
		session.ready = new Promise(() => {});
		expect(RuntimeConfig.getSnapshotOrNull()).toBeNull();

		for (const [path] of guardedPages) {
			const router = openCold(path);
			await Promise.resolve();
			expect(router.getState().error).toBeUndefined();
			expect(router.getState().location.pathname).toBe(path);
			router.destroy();
		}

		const app = openCold(Routes.APP);
		await Promise.resolve();
		expect(app.getState().error).toBeUndefined();
		app.destroy();

		activateInstance({self_hosted: true, gift_codes_enabled: true});
		expect(RuntimeConfig.isSelfHosted()).toBe(true);
		expect(RuntimeConfig.directMessagesDisabled).toBe(false);
		expect(RuntimeConfig.giftCodesEnabled).toBe(true);
	});

	it.each(guardedPages)(
		'sends %s to %s once the restored instance turns out not to offer it',
		async (path, fallback) => {
			let restore = (): void => {};
			session.initialized = false;
			session.authenticated = false;
			session.ready = new Promise((resolve) => {
				restore = () => resolve();
			});

			const router = openCold(path);
			await Promise.resolve();
			expect(router.getState().location.pathname).toBe(path);

			activateInstance({self_hosted: false, gift_codes_enabled: false});
			session.initialized = true;
			session.authenticated = true;
			restore();
			await session.ready;
			await Promise.resolve();

			expect(RouterUtils.replaceWith).toHaveBeenCalledWith(fallback);
			router.destroy();
		},
	);

	it.each(guardedPages)('keeps %s open once the restored instance offers it', async (path) => {
		let restore = (): void => {};
		session.initialized = false;
		session.authenticated = false;
		session.ready = new Promise((resolve) => {
			restore = () => resolve();
		});

		const router = openCold(path);
		activateInstance({self_hosted: true, gift_codes_enabled: true});
		session.initialized = true;
		session.authenticated = true;
		restore();
		await session.ready;
		await Promise.resolve();

		expect(RouterUtils.replaceWith).not.toHaveBeenCalled();
		expect(router.getState().location.pathname).toBe(path);
		router.destroy();
	});
});
