/**
 * Direction arrows of a route, at the multiples of a spacing of the distance from the start,
 * measured on the full route (not on the line simplified for the zoom).
 *
 * The spacing is set at each whole zoom level and halved at the next one: the arrows of a zoom are
 * kept at the next one, which adds one between each pair. No arrow moves when zooming or panning.
 */

/** Cumulative distance (world units) of every point of a polyline from its first point */
export function cumulativeDistances(xs: Float64Array, ys: Float64Array): Float64Array {
	const n = xs.length;
	const cum = new Float64Array(n);
	for (let i = 1; i < n; i++) {
		const dx = (xs[i] as number) - (xs[i - 1] as number);
		const dy = (ys[i] as number) - (ys[i - 1] as number);
		cum[i] = (cum[i - 1] as number) + Math.hypot(dx, dy);
	}
	return cum;
}

/**
 * Spacing of the arrows in world units, from a distance in CSS px at the whole zoom level: at a
 * fractional zoom the arrows are from `px` to 2 x `px` apart on the screen
 */
export function arrowSpacing(px: number, zoom: number): number {
	return px / (256 * 2 ** Math.floor(zoom + 1e-9));
}

/**
 * Arrows along the simplified line of a route, at the distances k x spacing (k >= 1) from the start
 * of the full route. An arrow exactly on a vertex belongs to the segment starting there.
 * @param kept vertices of the simplified line (indices in xs / ys)
 * @param cum cumulative distance of every point of the full route (cumulativeDistances)
 * @param spacing distance between two arrows (world units, see arrowSpacing)
 * @param box only the segments crossing this box: min x, min y, max x, max y
 * @param max max number of arrows
 * @param cb position and direction (radians) of an arrow, k: its number from the start
 * @returns number of arrows
 */
export function routeArrows(
	xs: Float64Array,
	ys: Float64Array,
	cum: Float64Array,
	kept: readonly number[],
	spacing: number,
	box: readonly [
		number,
		number,
		number,
		number,
	],
	max: number,
	cb: (x: number, y: number, rotation: number, k: number) => void,
): number {
	let count = 0;
	if (!(spacing > 0)) {
		return count;
	}

	for (let j = 1; j < kept.length && count < max; j++) {
		const i0 = kept[j - 1] as number;
		const i1 = kept[j] as number;
		const ax = xs[i0] as number;
		const ay = ys[i0] as number;
		const bx = xs[i1] as number;
		const by = ys[i1] as number;

		// segment outside of the box
		if (
			Math.max(ax, bx) < box[0] ||
			Math.min(ax, bx) > box[2] ||
			Math.max(ay, by) < box[1] ||
			Math.min(ay, by) > box[3]
		) {
			continue;
		}

		// distances on the full route: the same for every zoom
		const d0 = cum[i0] as number;
		const d1 = cum[i1] as number;
		const len = d1 - d0;
		if (len <= 0) {
			continue;
		}
		const rotation = Math.atan2(by - ay, bx - ax);
		// first k with k x spacing >= d0, tested with the same products as the end of the loop
		// (d0 / spacing can be rounded): each arrow belongs to exactly one segment
		let k = Math.max(1, Math.ceil(d0 / spacing));
		if (k > 1 && (k - 1) * spacing >= d0) {
			k--;
		}
		while (k * spacing < d0) {
			k++;
		}
		for (; k * spacing < d1; k++) {
			const t = (k * spacing - d0) / len;
			cb(ax + (bx - ax) * t, ay + (by - ay) * t, rotation, k);
			if (++count >= max) {
				break;
			}
		}
	}
	return count;
}
