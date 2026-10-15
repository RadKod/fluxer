// SPDX-License-Identifier: AGPL-3.0-or-later

import {resolveModalBackdropMotionSpec, resolveModalMotionSpec} from '@app/features/app/components/dialogs/ModalMotion';
import {describe, expect, it} from 'vitest';

const EASE_OUT = [0.23, 1, 0.32, 1];

describe('modal motion', () => {
	it('opens a window in 160ms on the strong ease-out from a slight scale and closes it faster', () => {
		const spec = resolveModalMotionSpec({
			transitionPreset: 'default',
			prefersReducedMotion: false,
			isFullscreenOnMobile: false,
		});
		expect(spec.initial).toEqual({opacity: 0, scale: 0.98});
		expect(spec.animate).toEqual({opacity: 1, scale: 1});
		expect(spec.transition).toEqual({duration: 0.16, ease: EASE_OUT});
		expect(spec.exit).toEqual({opacity: 0, scale: 0.98, transition: {duration: 0.12, ease: EASE_OUT}});
	});

	it('keeps the reduced motion and instant windows still', () => {
		expect(
			resolveModalMotionSpec({transitionPreset: 'default', prefersReducedMotion: true, isFullscreenOnMobile: false})
				.transition,
		).toEqual({duration: 0});
		expect(
			resolveModalMotionSpec({transitionPreset: 'instant', prefersReducedMotion: false, isFullscreenOnMobile: false})
				.transition,
		).toEqual({duration: 0});
	});

	it('rests the backdrop at the upstream 85% black', () => {
		const backdrop = resolveModalBackdropMotionSpec({
			transitionPreset: 'default',
			prefersReducedMotion: false,
			isMobile: false,
		});
		expect(backdrop.animate).toEqual({opacity: 0.85});
		expect(backdrop.exit).toEqual({opacity: 0});
	});
});
