// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

// happy-dom has no layout or media queries, so the stylesheet is read (like FeedCommentsCss.test.ts).
const read = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
const css = read('./FeedSuggestions.module.css');
const card = read('./FeedProfileAside.module.css');

// The declarations of the rule whose whole selector is `selector` (a regular expression source), at any depth.
const rule = (source: string, selector: string) =>
	source.match(new RegExp(`(?:^|\\n)\\t*${selector} \\{([^}]*)\\}`))?.[1] ?? '';
const TOUCH = '@media (max-width: 640px), (pointer: coarse) {';
const FINE = '@media (hover: hover) and (pointer: fine) {';

// The coal and dark rules, read without comments and on one line: the formatter breaks long selectors over lines.
const flat = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ');
const THEME = ':global(html:is(.theme-coal, .theme-dark))';
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The declarations of every rule for `prefix selector`, alone or in a selector list.
const themed = (source: string, selector: string, prefix = THEME) =>
	[
		...flat(source).matchAll(
			new RegExp(`(?:^|[{},]) *${escapeRegExp(`${prefix} ${selector}`)}(?:,[^{]*)? \\{([^}]*)\\}`, 'g'),
		),
	]
		.map((found) => found[1])
		.join(' ');

describe('feed suggestions design', () => {
	it('uses the theme tokens of the profile card and no fixed colour', () => {
		const section = rule(css, '\\.section');
		// The same surface as the profile card above it.
		for (const token of [
			'border: 0.0625rem solid var(--background-modifier-accent);',
			'border-radius: var(--radius-2xl);',
			'background-color: var(--background-secondary-alt);',
		]) {
			expect(rule(card, '\\.card')).toContain(token);
			expect(section).toContain(token);
		}
		expect(section).toContain('padding: 0.75rem;');
		expect(rule(css, '\\.heading')).toContain('color: var(--text-primary);');
		expect(rule(css, '\\.name')).toContain('color: var(--text-primary);');
		expect(rule(css, '\\.detail')).toContain('color: var(--text-primary-muted);');
		expect(rule(css, '\\.joined')).toContain('color: var(--text-primary-muted);');
		// Colours come only from the theme: no hex, rgb, hsl or named colour.
		expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|oklch\(|:\s*(white|black)\b/i);
	});

	it('cuts long names to one line', () => {
		expect(rule(css, '\\.identity')).toContain('min-width: 0;');
		expect(rule(css, '\\.names')).toContain('min-width: 0;');
		for (const selector of ['\\.name', '\\.detail']) {
			const declarations = rule(css, selector);
			expect(declarations).toContain('overflow: hidden;');
			expect(declarations).toContain('text-overflow: ellipsis;');
			expect(declarations).toContain('white-space: nowrap;');
		}
	});

	it('gives buttons a 44px target on touch', () => {
		expect(rule(css, '\\.row')).toContain('min-height: 2.75rem;');
		const touch = css.slice(css.indexOf(TOUCH));
		expect(css.indexOf(TOUCH)).toBeGreaterThan(-1);
		// Three parts, to outrank Fluxer's .button.small (0,2,0), like the profile card's Your posts button.
		expect(rule(touch, '\\.section \\.row \\.action')).toContain('min-height: 2.75rem;');
	});
});

describe('feed suggestions in the coal and dark themes', () => {
	it('keeps the profile card as a card: 12px corners and the top light', () => {
		const declarations = themed(card, '.card');
		expect(declarations).toContain('border-radius: var(--radius-xl);');
		expect(declarations).toContain('box-shadow: inset 0 0.0625rem 0 var(--surface-highlight);');
	});

	it('lays the sections flat on the rail, a full-width hairline between them, under a 13px heading', () => {
		const section = themed(css, '.section');
		expect(section).toContain('padding: 0;');
		expect(section).toContain('border: none;');
		expect(section).toContain('border-radius: 0;');
		expect(section).toContain('background-color: transparent;');
		const next = themed(css, '.section + .section');
		expect(next).toContain('border-top: 0.0625rem solid var(--border-color);');
		const heading = themed(css, '.heading');
		expect(heading).toContain('font-size: 0.8125rem;');
		expect(heading).toContain('font-weight: 700;');
	});

	it('fades each section in once, 160ms, not under reduced motion; no row animates', () => {
		const section = themed(css, '.section');
		expect(section).toMatch(/animation: \w+ var\(--duration-popout, 160ms\) var\(--ease-out-quart/);
		const name = section.match(/animation: (\w+)/)?.[1];
		const keyframes = flat(css).match(new RegExp(`@keyframes ${name} \\{ from \\{([^}]*)\\}`))?.[1] ?? '';
		expect(keyframes).toContain('opacity: 0;');
		expect(keyframes).toContain('transform: translateY(0.25rem);');
		expect(themed(css, '.section', ':global(html.reduced-motion)')).toContain('animation: none;');
		expect(flat(css)).not.toMatch(/\.row[^{]*\{[^}]*animation/);
		expect(css).not.toMatch(/infinite/);
	});

	it('gives rows a rounded hover for a mouse in a focused window, 120ms ease-out-quart, 2px apart', () => {
		expect(themed(css, '.list')).toContain('gap: 0.125rem;');
		const row = themed(css, '.row');
		expect(row).toContain('border-radius: 0.5rem;');
		expect(row).toContain('transition: background-color var(--duration-hover, 120ms) var(--ease-out-quart');
		const hover = flat(css.slice(css.indexOf(FINE)));
		expect(hover).toContain('.window-focused');
		expect(hover).toMatch(/\.row:hover \{ background-color: var\(--background-modifier-hover\);/);
		expect(themed(css, '.row', ':global(html.reduced-motion)')).toContain('transition: none;');
	});

	it('mutes the detail line, shows online in green, the action as a pill and Joined in the light accent', () => {
		expect(themed(css, '.detail')).toContain('color: var(--text-tertiary);');
		expect(rule(css, '\\.onlineDot')).toContain('background-color: var(--status-online);');
		expect(themed(css, '.row .communityIcon')).toContain('border-radius: 30%;');
		expect(themed(css, '.action')).toContain('border-radius: var(--radius-full);');
		expect(themed(css, '.joined')).toContain('color: var(--brand-primary-light);');
	});
});
