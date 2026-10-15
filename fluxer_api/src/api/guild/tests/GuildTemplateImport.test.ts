// SPDX-License-Identifier: AGPL-3.0-or-later

import {createTestAccount} from '@app/api/auth/tests/AuthTestUtils';
import {createGuildID} from '@app/api/BrandedTypes';
import {getGuildChannels, getRoles} from '@app/api/guild/tests/GuildTestUtils';
import {getGuildRepository, getLimitConfigService} from '@app/api/middleware/ServiceSingletons';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {ChannelTypes, Permissions} from '@fluxer/constants/src/ChannelConstants';
import {SystemChannelFlags} from '@fluxer/constants/src/GuildConstants';
import {CHANNEL_TOPIC_MAX_LENGTH, VOICE_CHANNEL_USER_LIMIT_MAX} from '@fluxer/constants/src/LimitConstants';
import {MessageNotifications} from '@fluxer/constants/src/NotificationConstants';
import type {GuildResponse} from '@fluxer/schema/src/domains/guild/GuildResponseSchemas';
import {afterAll, beforeAll, beforeEach, describe, expect, test} from 'vitest';

describe('Guild Template Import', () => {
	let harness: ApiTestHarness;
	beforeAll(async () => {
		harness = await createApiTestHarness();
	});
	afterAll(async () => {
		await harness?.shutdown();
	});
	beforeEach(async () => {
		await harness.reset();
	});
	test('imports @everyone role from template using role name instead of only ID=0', async () => {
		const account = await createTestAccount(harness);
		const guild = await createBuilder<GuildResponse>(harness, account.token)
			.post('/guilds')
			.body({
				name: 'Template Guild',
				template: {
					name: 'Template Source',
					description: null,
					verification_level: 1,
					default_message_notifications: 1,
					explicit_content_filter: 1,
					system_channel_id: 2001,
					afk_timeout: 300,
					system_channel_flags: 0,
					roles: [
						{
							id: 987654321,
							name: '@everyone',
							permissions: Permissions.VIEW_CHANNEL.toString(),
						},
						{
							id: 2222,
							name: 'Moderators',
							permissions: Permissions.MANAGE_MESSAGES.toString(),
							hoist: true,
							mentionable: true,
						},
					],
					channels: [
						{
							id: 2001,
							type: ChannelTypes.GUILD_TEXT,
							name: 'general',
							position: 0,
						},
					],
				},
			})
			.execute();
		const roles = await getRoles(harness, account.token, guild.id);
		const everyoneRole = roles.find((role) => role.id === guild.id);
		const moderatorsRole = roles.find((role) => role.name === 'Moderators');
		expect(everyoneRole).toBeDefined();
		expect(everyoneRole?.name).toBe('@everyone');
		expect(everyoneRole?.position).toBe(0);
		expect(BigInt(everyoneRole?.permissions ?? '0')).toBe(Permissions.VIEW_CHANNEL);
		expect(moderatorsRole).toBeDefined();
		expect(moderatorsRole?.position).toBe(1);
	});
	test('sanitises template-level guild settings during import', async () => {
		const account = await createTestAccount(harness);
		const guild = await createBuilder<GuildResponse>(harness, account.token)
			.post('/guilds')
			.body({
				name: 'Sanitised Guild',
				template: {
					name: 'Template Source',
					description: null,
					verification_level: 999,
					default_message_notifications: 42,
					explicit_content_filter: 42,
					system_channel_id: 3001,
					afk_timeout: 5,
					system_channel_flags: SystemChannelFlags.SUPPRESS_JOIN_NOTIFICATIONS | (1 << 12),
					roles: [
						{
							id: 0,
							name: '@everyone',
							permissions: DEFAULT_EVERYONE_PERMISSIONS,
						},
					],
					channels: [
						{
							id: 3001,
							type: ChannelTypes.GUILD_TEXT,
							name: 'general',
							position: 0,
						},
					],
				},
			})
			.execute();
		expect(guild.verification_level).toBe(3);
		expect(guild.default_message_notifications).toBe(1);
		expect(guild.explicit_content_filter).toBe(2);
		expect(guild.system_channel_flags).toBe(SystemChannelFlags.SUPPRESS_JOIN_NOTIFICATIONS);
		expect(guild.afk_timeout).toBe(60);
	});
	test('maps supported competitor-only channel types to Fluxer equivalents and ignores unsupported ones', async () => {
		const account = await createTestAccount(harness);
		const guild = await createBuilder<GuildResponse>(harness, account.token)
			.post('/guilds')
			.body({
				name: 'Compatibility Guild',
				template: {
					name: 'Template Source',
					description: null,
					verification_level: 0,
					default_message_notifications: 0,
					explicit_content_filter: 0,
					system_channel_id: '4102',
					afk_timeout: 300,
					system_channel_flags: 0,
					roles: [
						{
							id: '0',
							name: '@everyone',
							permissions: DEFAULT_EVERYONE_PERMISSIONS,
						},
					],
					channels: [
						{
							id: '4101',
							type: ChannelTypes.GUILD_CATEGORY,
							name: 'Main',
							position: 0,
						},
						{
							id: '4102',
							type: ChannelTypes.GUILD_ANNOUNCEMENT,
							name: 'announcements',
							parent_id: '4101',
							position: 1,
						},
						{
							id: '4103',
							type: 13,
							name: 'town-hall',
							parent_id: '4101',
							position: 2,
						},
						{
							id: '4104',
							type: 16,
							name: 'media-feed',
							parent_id: '4101',
							position: 3,
						},
					],
				},
			})
			.execute();
		const channels = await getGuildChannels(harness, account.token, guild.id);
		const categoryChannel = channels.find((channel) => channel.name === 'Main');
		const announcementsChannel = channels.find((channel) => channel.name === 'announcements');
		const stageChannel = channels.find((channel) => channel.name === 'town-hall');
		const mediaChannel = channels.find((channel) => channel.name === 'media-feed');
		expect(categoryChannel).toBeDefined();
		expect(announcementsChannel).toBeDefined();
		expect(announcementsChannel?.type).toBe(ChannelTypes.GUILD_TEXT);
		expect(announcementsChannel?.parent_id).toBe(categoryChannel?.id ?? null);
		expect(stageChannel).toBeDefined();
		expect(stageChannel?.type).toBe(ChannelTypes.GUILD_VOICE);
		expect(stageChannel?.parent_id).toBe(categoryChannel?.id ?? null);
		expect(mediaChannel).toBeUndefined();
		expect(guild.system_channel_id).toBe(announcementsChannel?.id ?? null);
	});
	test('accepts template roles and channels with empty names', async () => {
		const account = await createTestAccount(harness);
		const guild = await createBuilder<GuildResponse>(harness, account.token)
			.post('/guilds')
			.body({
				name: 'Empty Names Guild',
				template: {
					name: 'Template Source',
					description: null,
					verification_level: 0,
					default_message_notifications: 0,
					explicit_content_filter: 0,
					system_channel_id: 5001,
					afk_timeout: 300,
					system_channel_flags: 0,
					roles: [
						{id: 0, name: '@everyone', permissions: DEFAULT_EVERYONE_PERMISSIONS},
						{id: 5100, name: '', permissions: DEFAULT_EVERYONE_PERMISSIONS},
					],
					channels: [
						{id: 5001, type: ChannelTypes.GUILD_TEXT, name: 'general', position: 0},
						{id: 5002, type: ChannelTypes.GUILD_TEXT, name: '', position: 1},
					],
				},
			})
			.execute();
		const roles = await getRoles(harness, account.token, guild.id);
		const channels = await getGuildChannels(harness, account.token, guild.id);
		expect(roles.some((role) => role.name === '')).toBe(true);
		expect(channels.some((channel) => channel.name === '')).toBe(true);
	});
	test.each(['😀', 'not an emoji'])('drops imported role icons on an unboosted guild (%s)', async (unicodeEmoji) => {
		const account = await createTestAccount(harness);
		const guild = await createBuilder<GuildResponse>(harness, account.token)
			.post('/guilds')
			.body({
				name: 'Imported Icons',
				template: buildMinimalTemplate({
					roles: [
						{id: 0, name: '@everyone', permissions: DEFAULT_EVERYONE_PERMISSIONS},
						{id: 6100, name: 'Unicode', permissions: '0', unicode_emoji: unicodeEmoji},
						{id: 6101, name: 'Custom', permissions: '0', icon: 'custom-hash', icon_emoji_id: '123'},
					],
				}),
			})
			.expect(200)
			.execute();
		const roles = await getRoles(harness, account.token, guild.id);
		expect(roles.filter((role) => role.name !== '@everyone')).toHaveLength(2);
		for (const role of roles) {
			expect(role.unicode_emoji).toBeNull();
			expect(role.icon_emoji_id).toBeNull();
		}
		const stored = await getGuildRepository().listRoles(createGuildID(BigInt(guild.id)));
		expect(stored.every((role) => role.iconHash === null)).toBe(true);
	});
	test.each(['😀', 'not an emoji'])(
		'honours an operator role icon grant while dropping invalid emoji (%s)',
		async (unicodeEmoji) => {
			const limits = getLimitConfigService();
			const snapshot = limits.getConfigSnapshot();
			await limits.updateConfig({
				...snapshot,
				rules: [...snapshot.rules, {id: 'operator_role_icons', limits: {feature_role_icons: 1}}],
			});
			try {
				const account = await createTestAccount(harness);
				const guild = await createBuilder<GuildResponse>(harness, account.token)
					.post('/guilds')
					.body({
						name: 'Operator Icons',
						template: buildMinimalTemplate({
							roles: [
								{id: 0, name: '@everyone', permissions: DEFAULT_EVERYONE_PERMISSIONS},
								{id: 6100, name: 'Unicode', permissions: '0', unicode_emoji: unicodeEmoji},
							],
						}),
					})
					.expect(200)
					.execute();
				const role = (await getRoles(harness, account.token, guild.id)).find((role) => role.name === 'Unicode');
				expect(role?.unicode_emoji).toBe(unicodeEmoji === '😀' ? '😀' : null);
				expect(role?.icon_emoji_id).toBeNull();
			} finally {
				await limits.updateConfig(snapshot);
			}
		},
	);
	test.each([
		['a negative slowmode', {rate_limit_per_user: -1}],
		['a slowmode above the channel maximum', {rate_limit_per_user: 1_000_000_000}],
		['a fractional position', {position: 0.5}],
		['a negative position', {position: -3}],
		['a topic above the template maximum', {topic: 'x'.repeat(4097)}],
		['a name above the channel maximum', {name: 'x'.repeat(101)}],
		['a negative user limit', {type: ChannelTypes.GUILD_VOICE, user_limit: -1}],
		['a voice connection limit above the maximum', {type: ChannelTypes.GUILD_VOICE, voice_connection_limit: 100_000}],
		['a negative voice connection limit', {type: ChannelTypes.GUILD_VOICE, voice_connection_limit: -5}],
	])('rejects a template channel with %s', async (_label, overrides) => {
		const account = await createTestAccount(harness);
		await createBuilder(harness, account.token)
			.post('/guilds')
			.body({
				name: 'Bounded Guild',
				template: buildMinimalTemplate({
					channels: [{id: 6001, type: ChannelTypes.GUILD_TEXT, name: 'general', position: 0, ...overrides}],
				}),
			})
			.expect(400, 'INVALID_FORM_BODY')
			.execute();
	});
	test.each([
		['a negative colour', {color: -1}],
		['a colour above 0xffffff', {color: 0x1000000}],
		['a name above the role maximum', {name: 'x'.repeat(101)}],
	])('rejects a template role with %s', async (_label, overrides) => {
		const account = await createTestAccount(harness);
		await createBuilder(harness, account.token)
			.post('/guilds')
			.body({
				name: 'Bounded Guild',
				template: buildMinimalTemplate({
					roles: [
						{id: 0, name: '@everyone', permissions: DEFAULT_EVERYONE_PERMISSIONS},
						{id: 6100, name: 'Role', permissions: '0', ...overrides},
					],
				}),
			})
			.expect(400, 'INVALID_FORM_BODY')
			.execute();
	});
	test('clamps imported voice user limits to the channel maximum and keeps channels readable', async () => {
		const account = await createTestAccount(harness);
		const guild = await createBuilder<GuildResponse>(harness, account.token)
			.post('/guilds')
			.body({
				name: 'Stage Guild',
				template: buildMinimalTemplate({
					channels: [
						{id: 6001, type: ChannelTypes.GUILD_TEXT, name: 'general', position: 0, rate_limit_per_user: 30},
						{id: 6002, type: 13, name: 'town-hall', position: 1, user_limit: 10_000},
						{id: 6003, type: ChannelTypes.GUILD_VOICE, name: 'lounge', position: 2, voice_connection_limit: 100},
					],
				}),
			})
			.execute();
		const channels = await getGuildChannels(harness, account.token, guild.id);
		expect(channels.find((channel) => channel.name === 'general')?.rate_limit_per_user).toBe(30);
		expect(channels.find((channel) => channel.name === 'town-hall')?.user_limit).toBe(VOICE_CHANNEL_USER_LIMIT_MAX);
		expect(channels.find((channel) => channel.name === 'lounge')?.voice_connection_limit).toBe(100);
	});
	test('accepts forum-length topics and shortens them to the channel topic limit', async () => {
		const account = await createTestAccount(harness);
		const longTopic = `${'a'.repeat(CHANNEL_TOPIC_MAX_LENGTH - 1)}\u{1F600}${'b'.repeat(300)}`;
		const guild = await createBuilder<GuildResponse>(harness, account.token)
			.post('/guilds')
			.body({
				name: 'Forum Guild',
				template: buildMinimalTemplate({
					channels: [
						{id: 6001, type: ChannelTypes.GUILD_TEXT, name: 'general', position: 0, topic: longTopic},
						{id: 6002, type: 15, name: 'projects', position: 1, topic: 'c'.repeat(1356)},
					],
				}),
			})
			.execute();
		const channels = await getGuildChannels(harness, account.token, guild.id);
		const general = channels.find((channel) => channel.name === 'general');
		expect(general?.topic).toBe('a'.repeat(CHANNEL_TOPIC_MAX_LENGTH - 1));
		expect(channels.find((channel) => channel.name === 'projects')).toBeUndefined();
	});
	test('defaults a community created without a template to mention-only notifications', async () => {
		const account = await createTestAccount(harness);
		const guild = await createBuilder<GuildResponse>(harness, account.token)
			.post('/guilds')
			.body({name: 'Plain Guild'})
			.execute();
		expect(guild.default_message_notifications).toBe(MessageNotifications.ONLY_MENTIONS);
	});
	test('keeps all-messages notifications when the template asks for them', async () => {
		const account = await createTestAccount(harness);
		const guild = await createBuilder<GuildResponse>(harness, account.token)
			.post('/guilds')
			.body({
				name: 'All Messages Guild',
				template: {
					name: 'Template Source',
					description: null,
					verification_level: 0,
					default_message_notifications: MessageNotifications.ALL_MESSAGES,
					explicit_content_filter: 0,
					system_channel_id: 6001,
					afk_timeout: 300,
					system_channel_flags: 0,
					roles: [{id: 0, name: '@everyone', permissions: DEFAULT_EVERYONE_PERMISSIONS}],
					channels: [{id: 6001, type: ChannelTypes.GUILD_TEXT, name: 'general', position: 0}],
				},
			})
			.execute();
		expect(guild.default_message_notifications).toBe(MessageNotifications.ALL_MESSAGES);
	});
});

const DEFAULT_EVERYONE_PERMISSIONS = Permissions.VIEW_CHANNEL.toString();

function buildMinimalTemplate(overrides: {channels?: Array<object>; roles?: Array<object>}) {
	return {
		name: 'Template Source',
		description: null,
		verification_level: 0,
		default_message_notifications: 0,
		explicit_content_filter: 0,
		system_channel_id: 6001,
		afk_timeout: 300,
		system_channel_flags: 0,
		roles: overrides.roles ?? [{id: 0, name: '@everyone', permissions: DEFAULT_EVERYONE_PERMISSIONS}],
		channels: overrides.channels ?? [{id: 6001, type: ChannelTypes.GUILD_TEXT, name: 'general', position: 0}],
	};
}
