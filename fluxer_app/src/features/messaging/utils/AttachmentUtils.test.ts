// SPDX-License-Identifier: AGPL-3.0-or-later

import {FileSizeTooLargeModal} from '@app/features/messaging/components/alerts/FileSizeTooLargeModal';
import {getMaxAttachmentFileSize} from '@app/features/messaging/utils/AttachmentUtils';
import {ATTACHMENT_MAX_SIZE_NON_PREMIUM, ATTACHMENT_MAX_SIZE_PREMIUM} from '@fluxer/constants/src/LimitConstants';
import type {LimitConfigSnapshot} from '@fluxer/limits/src/LimitTypes';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const state = vi.hoisted(() => ({
	traits: [] as Array<string>,
	showPremium: true,
	channels: new Map<string, {guildId: string | null}>(),
	guilds: new Map<string, {features: Set<string>}>(),
	selectedChannelId: 'selected',
	snapshot: null as LimitConfigSnapshot | null,
}));

vi.mock('@app/features/app/state/InstanceSnapshotStore', () => ({default: {getLimitsForInstance: () => null}}));
vi.mock('@app/features/app/state/RuntimeConfig', () => ({
	default: {getSnapshotOrNull: () => ({limits: state.snapshot})},
}));
vi.mock('@app/features/channel/state/Channels', () => ({
	default: {getChannel: (id: string) => state.channels.get(id)},
}));
vi.mock('@app/features/guild/state/Guilds', () => ({
	default: {getGuild: (id: string) => state.guilds.get(id)},
}));
vi.mock('@app/features/navigation/state/SelectedChannel', () => ({
	default: {
		get currentChannelId() {
			return state.selectedChannelId;
		},
	},
}));
vi.mock('@app/features/navigation/state/SelectedGuild', () => ({default: {selectedGuildId: 's3'}}));
vi.mock('@app/features/user/state/Users', () => ({
	default: {
		getCurrentUser: () => ({traits: state.traits}),
		get currentUser() {
			return {traits: state.traits, isPremium: () => state.traits.includes('premium')};
		},
	},
}));

vi.mock('@lingui/core/macro', () => ({msg: (descriptor: unknown) => descriptor}));
vi.mock('@lingui/react/macro', () => ({
	useLingui: () => ({
		i18n: {
			locale: 'en-US',
			_: (descriptor: {message: string}, values: Record<string, string> = {}) =>
				descriptor.message.replace(/[{]([a-zA-Z]+)[}]/g, (_, key: string) => values[key] ?? key),
		},
	}),
}));
vi.mock('@app/features/i18n/utils/CommonMessageDescriptors', () => ({
	CANCEL_DESCRIPTOR: {message: 'Cancel'},
	GET_PREMIUM_DESCRIPTOR: {message: 'Get {premiumProductName}'},
}));
vi.mock('@app/features/app/components/alerts/GenericErrorModal', () => ({
	GenericErrorModal: ({message}: {message: string}) => createElement('p', null, message),
}));
vi.mock('@app/features/app/components/dialogs/ConfirmModal', () => ({
	ConfirmModal: ({description, primaryText}: {description: string; primaryText: string}) =>
		createElement('p', null, description, createElement('button', {type: 'button'}, primaryText)),
}));
vi.mock('@app/features/premium/commands/PremiumModalCommands', () => ({open: vi.fn()}));
vi.mock('@app/features/premium/utils/PremiumUtils', () => ({
	getPremiumProductName: () => 'Plus',
	shouldShowPremiumFeatures: () => state.showPremium,
}));
vi.mock('@app/features/messaging/utils/FileUtils', () => ({
	formatFileSize: (_locale: string, size: number) => String(size),
}));

beforeEach(() => {
	state.traits = [];
	state.showPremium = true;
	state.channels = new Map([
		['selected', {guildId: 's3'}],
		['level-two', {guildId: 's2'}],
		['level-three', {guildId: 's3'}],
		['unboosted', {guildId: 's0'}],
		['dm', {guildId: null}],
		['notes', {guildId: null}],
		['missing-guild', {guildId: 'missing'}],
	]);
	state.guilds = new Map([
		['s0', {features: new Set<string>()}],
		['s2', {features: new Set(['BOOST_LEVEL_2'])}],
		['s3', {features: new Set(['BOOST_LEVEL_3'])}],
	]);
	state.selectedChannelId = 'selected';
	state.snapshot = {
		traitDefinitions: ['premium'],
		rules: [
			{id: 'default', limits: {max_attachment_file_size: ATTACHMENT_MAX_SIZE_NON_PREMIUM}},
			{id: 'premium', filters: {traits: ['premium']}, limits: {max_attachment_file_size: ATTACHMENT_MAX_SIZE_PREMIUM}},
			{id: 's2', filters: {guildFeatures: ['BOOST_LEVEL_2']}, limits: {max_attachment_file_size: 50_000_000}},
			{id: 's3', filters: {guildFeatures: ['BOOST_LEVEL_3']}, limits: {max_attachment_file_size: 100_000_000}},
		],
	};
});

describe('target channel attachment limits through the real adapter', () => {
	it.each([
		['level-two', 50_000_000],
		['level-three', 100_000_000],
	] as const)('uses the target guild for %s', (channelId, expected) => {
		state.selectedChannelId = 'unboosted';
		expect(getMaxAttachmentFileSize(channelId)).toBe(expected);
	});

	it.each(['unboosted', 'dm', 'notes', 'missing-guild', 'unknown-channel', null])(
		'does not borrow the selected boosted guild for %s',
		(channelId) => {
			expect(getMaxAttachmentFileSize(channelId)).toBe(ATTACHMENT_MAX_SIZE_NON_PREMIUM);
		},
	);

	it.each(['level-two', 'level-three', 'dm', 'notes'])('preserves the personal premium limit for %s', (channelId) => {
		state.traits = ['premium'];
		expect(getMaxAttachmentFileSize(channelId)).toBe(ATTACHMENT_MAX_SIZE_PREMIUM);
	});

	it('reads current guild features again after a downgrade', () => {
		expect(getMaxAttachmentFileSize('level-three')).toBe(100_000_000);
		state.guilds.set('s3', {features: new Set()});
		expect(getMaxAttachmentFileSize('level-three')).toBe(ATTACHMENT_MAX_SIZE_NON_PREMIUM);
	});

	it('does not grant an unproven boost without a limits snapshot', () => {
		state.snapshot = null;
		expect(getMaxAttachmentFileSize('level-three')).toBe(ATTACHMENT_MAX_SIZE_NON_PREMIUM);
	});
});

describe('file size alert target and upgrade advice', () => {
	it('uses the personal limit when a caller has no target context yet', () => {
		const html = renderToStaticMarkup(createElement(FileSizeTooLargeModal, {}));
		expect(html).toContain(String(ATTACHMENT_MAX_SIZE_NON_PREMIUM));
		expect(html).not.toContain('100000000');
	});

	it('shows the target effective limit instead of the selected guild limit', () => {
		const html = renderToStaticMarkup(createElement(FileSizeTooLargeModal, {channelId: 'level-two'}));
		expect(html).toContain('50000000');
		expect(html).not.toContain('100000000');
		expect(html).toContain('Get Plus');
	});

	it('does not advertise another guild boost as a personal upgrade', () => {
		const premiumRule = state.snapshot?.rules.find((rule) => rule.id === 'premium');
		if (!premiumRule) throw new Error('Missing premium rule');
		premiumRule.limits.max_attachment_file_size = 40_000_000;
		const html = renderToStaticMarkup(createElement(FileSizeTooLargeModal, {channelId: 'level-two'}));
		expect(html).toContain('50000000');
		expect(html).not.toContain('Get Plus');
	});

	it('does not offer Plus to an existing premium user', () => {
		state.traits = ['premium'];
		const html = renderToStaticMarkup(createElement(FileSizeTooLargeModal, {channelId: 'level-two'}));
		expect(html).toContain(String(ATTACHMENT_MAX_SIZE_PREMIUM));
		expect(html).not.toContain('Get Plus');
	});

	it('keeps the administrator explanation when premium features are hidden', () => {
		state.showPremium = false;
		const html = renderToStaticMarkup(createElement(FileSizeTooLargeModal, {channelId: 'dm'}));
		expect(html).toContain(String(ATTACHMENT_MAX_SIZE_NON_PREMIUM));
		expect(html).toContain('This limit is configured by your instance administrator.');
		expect(html).not.toContain('Get Plus');
	});
});
