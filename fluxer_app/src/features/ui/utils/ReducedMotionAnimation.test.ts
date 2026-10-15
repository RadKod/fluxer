// SPDX-License-Identifier: AGPL-3.0-or-later

import {getReducedMotionProps, TOOLTIP_MOTION} from '@app/features/ui/utils/ReducedMotionAnimation';
import {describe, expect, it} from 'vitest';

describe('tooltip motion', () => {
	it('fades and scales a tooltip in 125ms on the strong ease-out', () => {
		expect(TOOLTIP_MOTION.initial).toEqual({opacity: 0, scale: 0.98});
		expect(TOOLTIP_MOTION.transition).toEqual({duration: 0.125, ease: [0.23, 1, 0.32, 1]});
	});

	it('drops the motion under reduced motion', () => {
		expect(getReducedMotionProps(TOOLTIP_MOTION, true).transition).toEqual({duration: 0});
	});
});
