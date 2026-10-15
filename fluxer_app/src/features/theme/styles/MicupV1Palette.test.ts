// SPDX-License-Identifier: AGPL-3.0-or-later

import {beforeAll, describe, expect, it, vi} from 'vitest';

// Micup: the coal and dark themes share one palette (cool charcoal surfaces, a white accent with near-black text on it,
// one ice-cyan signal for selection, focus and links); light and dark_legacy keep upstream. The generator is run in memory and its CSS is read back, so this checks the
// shipped tokens rather than the generator's source text.
const written = vi.hoisted(() => ({css: ''}));
vi.mock('node:fs', async (importOriginal) => {
	const fs = await importOriginal<typeof import('node:fs')>();
	return {
		...fs,
		mkdirSync: vi.fn(),
		writeFileSync: vi.fn((_path: unknown, data: unknown) => {
			written.css = String(data);
		}),
	};
});

type Tokens = Map<string, string>;

function block(css: string, selector: string): Tokens {
	const start = css.indexOf(`\n${selector} {\n`);
	expect(start, selector).toBeGreaterThan(-1);
	const body = css.slice(start + selector.length + 4, css.indexOf('\n}', start));
	return new Map([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1] ?? '', (m[2] ?? '').trim()]));
}

// Replaces var(--x) with the token's value; variables set outside the color system (--saturation-factor) stay as-is.
function resolve(tokens: Tokens, name: string, depth = 0): string {
	const value = tokens.get(name);
	expect(value, name).toBeDefined();
	if (depth > 20) throw new Error(`var() cycle at ${name}`);
	return (value ?? '').replace(/var\((--[\w-]+)\)/g, (match, ref: string) =>
		tokens.has(ref) ? resolve(tokens, ref, depth + 1) : match,
	);
}

// A saturation-aware tone at the default --saturation-factor (1) as hex, so it compares with the v1 hex values.
function toHex(value: string): string {
	const m = /^hsl\((\d+(?:\.\d+)?), calc\((\d+(?:\.\d+)?)% \* var\(--saturation-factor\)\), (\d+(?:\.\d+)?)%\)$/.exec(
		value,
	);
	if (!m) return value;
	const [h, s, l] = [Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100];
	const f = (n: number) => {
		const k = (n + h / 30) % 12;
		const c = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
		return Math.round(c * 255)
			.toString(16)
			.padStart(2, '0');
	};
	return `#${f(0)}${f(8)}${f(4)}`;
}

function theme(css: string, selector: string | null): Tokens {
	const root = block(css, ':root');
	return selector ? new Map([...root, ...block(css, selector)]) : root;
}

function hexHsl(hex: string): [number, number] {
	const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const d = max - min;
	if (d === 0) return [0, 0];
	const l = (max + min) / 2;
	const s = d / (1 - Math.abs(2 * l - 1));
	const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
	return [(h * 60 + 360) % 360, s * 100];
}

// Violet/indigo hues with visible saturation: upstream's brand (242), everyone mention (250), accent purple (278).
function purples(value: string): Array<string> {
	const hits: Array<string> = [];
	for (const m of value.matchAll(/hsla?\((\d+(?:\.\d+)?),\s*(?:calc\()?(\d+(?:\.\d+)?)%/g)) {
		if (Number(m[1]) >= 230 && Number(m[1]) <= 300 && Number(m[2]) > 20) hits.push(m[0]);
	}
	for (const m of value.matchAll(/#[0-9a-f]{6}\b/gi)) {
		const [h, s] = hexHsl(m[0]);
		if (h >= 230 && h <= 300 && s > 20) hits.push(m[0]);
	}
	return hits;
}

describe('Micup v1 palette in the coal and dark themes', () => {
	let css = '';
	beforeAll(async () => {
		await import('@app_scripts/GenerateColorSystem');
		css = written.css;
		expect(css).toContain(':root {');
	});

	it('renders one block for coal and dark, so the two themes are identical', () => {
		expect(css).toContain('\n.theme-coal, .theme-dark {\n');
		expect(css).not.toMatch(/\n\.theme-coal \{/);
	});

	it('paints the charcoal surfaces, hairlines, text ladder, signal and status colors', () => {
		const coal = theme(css, '.theme-coal, .theme-dark');
		const expected: Record<string, string> = {
			'--background-secondary': '#08090c',
			'--background-secondary-lighter': '#0d0e12',
			'--background-channel-header': '#101117',
			'--side-panel-background': '#101117',
			'--guild-list-foreground': '#1a1c23',
			'--background-primary': '#15161c',
			'--background-secondary-alt': '#1a1c23',
			'--background-textarea': '#1b1d24',
			'--background-tertiary': '#1e2028',
			'--background-header-secondary': '#262932',
			'--background-header-primary': '#262932',
			'--background-header-primary-hover': '#30343f',
			'--control-button-normal-text': '#9a9da7',
			'--control-button-hover-bg': '#1f222a',
			'--control-button-active-bg': '#262932',
			'--border-color': '#262932',
			'--border-color-hover': '#343842',
			'--background-modifier-accent': '#2a2d36',
			'--background-modifier-accent-focus': '#3a3e4a',
			'--panel-control-border': '#343842',
			'--panel-control-divider': '#262932',
			'--user-area-divider-color': '#262932',
			'--text-primary': '#f5f6f8',
			'--text-chat': '#e4e5ea',
			'--text-secondary': '#c6c8d0',
			'--text-primary-muted': '#9fa2ac',
			'--text-chat-muted': '#8f929d',
			'--text-tertiary': '#8f929d',
			'--text-tertiary-secondary': '#848792',
			'--text-tertiary-muted': '#848792',
			'--interactive-muted': '#7b7e89',
			'--interactive-active': '#f5f6f8',
			'--status-online': '#3ecf8e',
			'--status-idle': '#e8a33d',
			'--status-dnd': '#ff6b6b',
			'--status-offline': '#7b7e89',
			'--status-danger': '#ff6b6b',
			'--accent-signal': '#9147ff',
			'--accent-signal-strong': '#bf94ff',
			'--accent-signal-text': '#ffffff',
			'--focus-primary': '#9147ff',
			'--text-link': '#bf94ff',
		};
		for (const [name, value] of Object.entries(expected)) expect(toHex(resolve(coal, name)), name).toBe(value);
	});

	it('sets the overlays, controls, shadows and signal mixes of the coal and dark themes', () => {
		const coal = theme(css, '.theme-coal, .theme-dark');
		const signal = 'hsl(263.9, calc(99.9% * var(--saturation-factor)), 64%)';
		const expected: Record<string, string> = {
			'--background-modifier-hover': 'hsla(0, 0%, 100%, 0.05)',
			'--background-modifier-selected': 'hsla(0, 0%, 100%, 0.08)',
			'--panel-control-highlight': 'hsla(0, 0%, 100%, 0.06)',
			'--surface-highlight': 'hsla(0, 0%, 100%, 0.05)',
			'--button-secondary-fill': 'hsla(0, 0%, 100%, 0.06)',
			'--button-secondary-active-fill': 'hsla(0, 0%, 100%, 0.1)',
			'--button-outline-border': '1px solid hsla(0, 0%, 100%, 0.12)',
			'--button-outline-active-border': '1px solid hsla(0, 0%, 100%, 0.18)',
			'--scrollbar-thumb-bg': 'rgba(170, 172, 180, 0.32)',
			'--scrollbar-thumb-bg-hover': 'rgba(170, 172, 180, 0.5)',
			'--scrollbar-track-bg': 'transparent',
			'--shadow-md': '0 4px 12px rgba(0, 0, 0, 0.35)',
			'--shadow-lg': '0 8px 24px rgba(0, 0, 0, 0.45)',
			'--shadow-xl': '0 16px 48px rgba(0, 0, 0, 0.55)',
			'--accent-signal-soft': `color-mix(in srgb, ${signal} 12%, transparent)`,
			'--accent-signal-border': `color-mix(in srgb, ${signal} 40%, transparent)`,
			'--border-color-focus': `color-mix(in srgb, ${signal} 50%, transparent)`,
			'--glow-signal': `0 0 0 1px color-mix(in srgb, ${signal} 45%, transparent), 0 0 14px color-mix(in srgb, ${signal} 28%, transparent)`,
		};
		for (const [name, value] of Object.entries(expected)) expect(resolve(coal, name), name).toBe(value);
	});

	it('puts links, mentions, jump links, selection and focus on the signal hue', () => {
		const coal = theme(css, '.theme-coal, .theme-dark');
		for (const name of [
			'--text-link',
			'--accent-info',
			'--text-selection',
			'--border-color-focus',
			'--focus-primary',
			'--markup-mention-text',
			'--markup-mention-fill',
			'--markup-mention-border',
			'--markup-jump-link-text',
			'--markup-jump-link-fill',
			'--markup-jump-link-hover-fill',
			'--markup-interactive-hover-text',
			'--markup-interactive-hover-fill',
		]) {
			expect(resolve(coal, name), name).toMatch(
				/hsl\(26[34](?:\.\d)?, calc\(\d+(?:\.\d+)?% \* var\(--saturation-factor\)\)/,
			);
			expect(resolve(coal, name), name).not.toMatch(/hsla?\(198,/);
		}
	});

	it('keeps the saturated colors under the accessibility saturation setting', () => {
		const coal = theme(css, '.theme-coal, .theme-dark');
		for (const name of [
			'--status-online',
			'--status-idle',
			'--status-dnd',
			'--status-danger',
			'--focus-primary',
			'--accent-signal',
			'--accent-signal-strong',
			'--text-link',
		]) {
			expect(resolve(coal, name), name).toContain('calc(');
			expect(resolve(coal, name), name).toContain('% * var(--saturation-factor))');
		}
	});

	// The accent is the purple action color (#9147ff) with white text on it; hover a step darker, the light tint
	// carries links and mentions. Every other violet-ish token of the theme resolves to this hue.
	it('paints the accent purple with white text on it', () => {
		const coal = theme(css, '.theme-coal, .theme-dark');
		for (const name of [
			'--brand-primary',
			'--accent-primary',
			'--plutonium',
			'--accent-purple',
			'--alert-important-color',
		]) {
			expect(toHex(resolve(coal, name)), name).toBe('#9147ff');
		}
		for (const name of ['--brand-secondary', '--plutonium-hover']) {
			expect(toHex(resolve(coal, name)), name).toBe('#772ce8');
		}
		expect(toHex(resolve(coal, '--brand-primary-light'))).toBe('#bf94ff');
		expect(toHex(resolve(coal, '--markup-everyone-text'))).toBe('#bf94ff');
		for (const name of ['--text-on-brand-primary', '--brand-primary-fill', '--plutonium-text']) {
			expect(resolve(coal, name), name).toBe('#ffffff');
		}
	});

	// Upstream's violets (brand 242, everyone 250, accent purple 278) must not leak back: every saturated violet in the
	// coal and dark tokens sits on the accent hue.
	it('keeps every violet of the coal and dark tokens on the accent hue', () => {
		const coal = theme(css, '.theme-coal, .theme-dark');
		const hue = (hit: string) =>
			hit.startsWith('#') ? hexHsl(hit)[0] : Number(/hsla?\((\d+(?:\.\d+)?)/.exec(hit)?.[1] ?? Number.NaN);
		const stray = [...coal.keys()].flatMap((name) =>
			purples(resolve(coal, name))
				.filter((hit) => !(hue(hit) >= 262 && hue(hit) <= 266))
				.map((hit) => `${name}: ${hit}`),
		);
		expect(stray).toEqual([]);
	});

	// The primary button is the one blue-violet element of the coal and dark themes (#5967f4 with white text); the
	// hover fill is a step darker and the pressed fill another step. All three follow the saturation setting.
	it('fills the primary button with the purple action color', () => {
		const coal = theme(css, '.theme-coal, .theme-dark');
		expect(toHex(resolve(coal, '--button-primary-fill'))).toBe('#9147ff');
		expect(toHex(resolve(coal, '--button-primary-active-fill'))).toBe('#772ce8');
		expect(toHex(resolve(coal, '--button-primary-pressed-fill'))).toBe('#5c16c5');
		expect(resolve(coal, '--button-primary-text')).toBe('#ffffff');
		for (const name of ['--button-primary-fill', '--button-primary-active-fill', '--button-primary-pressed-fill']) {
			expect(resolve(coal, name), name).toContain('% * var(--saturation-factor))');
		}
		const light = theme(css, '.theme-light');
		expect(resolve(light, '--button-primary-fill')).toBe('hsl(139, calc(55% * var(--saturation-factor)), 44%)');
		expect(light.has('--button-primary-pressed-fill')).toBe(false);
	});

	it('keeps the light theme accent and surfaces upstream', () => {
		const light = theme(css, '.theme-light');
		expect(resolve(light, '--brand-primary')).toBe('hsl(242, calc(70% * var(--saturation-factor)), 55%)');
		expect(resolve(light, '--text-on-brand-primary')).toBe('hsl(0, 0%, 98%)');
		expect(resolve(light, '--brand-primary-fill')).toBe('hsl(0, 0%, 100%)');
		expect(resolve(light, '--background-primary')).toBe('hsl(220, calc(10% * var(--saturation-factor)), 98.5%)');
		expect(resolve(light, '--text-primary')).toBe('hsl(220, calc(10% * var(--saturation-factor)), 15%)');
		expect(light.has('--side-panel-background')).toBe(false);
		expect(resolve(light, '--text-link')).toBe('hsl(198, calc(92% * var(--saturation-factor)), 45%)');
		expect(resolve(light, '--shadow-lg')).toBe('0 4px 8px rgba(0, 0, 0, 0.15), 0 2px 4px rgba(0, 0, 0, 0.1)');
	});

	it('defines the signal, highlight and glow tokens in coal and dark only', () => {
		for (const selector of [null, '.theme-light', '.theme-dark_legacy']) {
			const other = selector ? block(css, selector) : theme(css, null);
			for (const name of [
				'--accent-signal',
				'--accent-signal-strong',
				'--accent-signal-soft',
				'--accent-signal-border',
				'--accent-signal-text',
				'--surface-highlight',
				'--glow-signal',
			]) {
				expect(other.has(name), `${selector ?? ':root'} ${name}`).toBe(false);
			}
		}
	});

	it('gives the verified badge one blue seal with a white tick in every theme', () => {
		const root = theme(css, null);
		expect(resolve(root, '--verified-badge-fill')).toBe('#0095f6');
		expect(resolve(root, '--verified-badge-check')).toBe('#ffffff');
		for (const selector of ['.theme-coal, .theme-dark', '.theme-light', '.theme-dark_legacy']) {
			for (const name of ['--verified-badge-fill', '--verified-badge-check']) {
				expect(block(css, selector).has(name), `${selector} ${name}`).toBe(false);
			}
		}
	});

	// Colors picked in TypeScript (the streamer nagbar, group DM avatars) read these with the upstream color as the
	// fallback, so only coal and dark define them.
	it('gives the streamer mode accent the accent color and the group DM tones neutral, in coal and dark only', () => {
		const coal = theme(css, '.theme-coal, .theme-dark');
		expect(toHex(resolve(coal, '--streamer-mode-accent'))).toBe('#9147ff');
		expect(resolve(coal, '--streamer-mode-accent-text')).toBe('#ffffff');
		expect(resolve(coal, '--group-dm-accent-violet')).toBe('#4d4d58');
		expect(resolve(coal, '--group-dm-accent-fuchsia')).toBe('#3f3f49');
		for (const selector of [null, '.theme-light', '.theme-dark_legacy']) {
			const other = selector ? block(css, selector) : theme(css, null);
			for (const name of [
				'--streamer-mode-accent',
				'--streamer-mode-accent-text',
				'--group-dm-accent-violet',
				'--group-dm-accent-fuchsia',
			]) {
				expect(other.has(name), `${selector ?? ':root'} ${name}`).toBe(false);
			}
		}
	});
});
