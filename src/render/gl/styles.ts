/**
 * Colors of the shapes (KnShapeLayer), uploaded in a RGBA8 texture read by the shaders:
 * changing the color of a shape (hover, hidden...) updates one texel, the geometry is untouched.
 */

import { SHAPE_STYLE_WIDTH } from "./shaders.ts";

export const STYLE_FILL = 0;
export const STYLE_STROKE = 1;

export class StyleTexture {
	/** packed colors (see color.ts), 2 per shape: fill, stroke */
	data: Uint32Array = new Uint32Array(SHAPE_STYLE_WIDTH);
	/** rows of the texture */
	rows = 1;
	/** rows changed since the last upload: [dirtyMin, dirtyMax) */
	dirtyMin = 0;
	dirtyMax = 1;

	/** Room for `count` shapes, every color reset to transparent */
	reset(count: number): void {
		const rows = Math.max(1, Math.ceil((count * 2) / SHAPE_STYLE_WIDTH));
		if (rows !== this.rows) {
			this.data = new Uint32Array(rows * SHAPE_STYLE_WIDTH);
			this.rows = rows;
		} else {
			this.data.fill(0);
		}
		this.dirtyMin = 0;
		this.dirtyMax = rows;
	}

	/** Set a color of a shape */
	set(shape: number, slot: number, color: number): void {
		const t = shape * 2 + slot;
		if (this.data[t] === color) {
			return;
		}
		this.data[t] = color;
		const row = Math.floor(t / SHAPE_STYLE_WIDTH);
		if (this.dirtyMin >= this.dirtyMax) {
			this.dirtyMin = row;
			this.dirtyMax = row + 1;
		} else {
			this.dirtyMin = Math.min(this.dirtyMin, row);
			this.dirtyMax = Math.max(this.dirtyMax, row + 1);
		}
	}
}
