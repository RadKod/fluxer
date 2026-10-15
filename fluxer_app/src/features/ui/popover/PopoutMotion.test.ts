// SPDX-License-Identifier: AGPL-3.0-or-later

import {getPopoutCloseDuration, getPopoutMotion, getPopoutTransformOrigin} from '@app/features/ui/popover/PopoutMotion';
import {describe, expect, it} from 'vitest';

const EASE_OUT = [0.23, 1, 0.32, 1];

describe('popout motion', () => {
	it('opens a smooth popout in 160ms on the strong ease-out from a slight scale', () => {
		const motion = getPopoutMotion('smooth', true, true);
		expect(motion.initial).toEqual({opacity: 0, scale: 0.98});
		expect(motion.animate).toEqual({opacity: 1, scale: 1, x: 0});
		expect(motion.transition).toEqual({duration: 0.16, ease: EASE_OUT});
	});

	it('closes a smooth popout faster than it opens and unmounts when the exit ends', () => {
		const motion = getPopoutMotion('smooth', true, false);
		expect(motion.animate).toEqual({opacity: 0, scale: 0.98, x: 0});
		expect(motion.transition).toEqual({duration: 0.12, ease: EASE_OUT});
		expect(getPopoutCloseDuration('smooth', false)).toBe(120);
	});

	it('keeps the profile slide and the instant cases', () => {
		expect(getPopoutMotion('profile-slide', true, true).transition).toEqual({duration: 0.14, ease: 'easeOut'});
		expect(getPopoutCloseDuration('profile-slide-inverted', false)).toBe(140);
		expect(getPopoutMotion('smooth', false, true).transition).toEqual({duration: 0});
		expect(getPopoutMotion('none', true, true).initial).toBe(false);
		expect(getPopoutCloseDuration('smooth', true)).toBe(0);
		expect(getPopoutCloseDuration('none', false)).toBe(0);
	});

	it.each([
		['bottom', 'center top'],
		['bottom-start', 'left top'],
		['bottom-end', 'right top'],
		['top', 'center bottom'],
		['top-start', 'left bottom'],
		['right', 'left center'],
		['right-start', 'left top'],
		['left-end', 'right bottom'],
	] as const)('scales a %s popout from the side facing its trigger (%s)', (placement, origin) => {
		expect(getPopoutTransformOrigin(placement)).toBe(origin);
	});
});
