import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { latY, lngX } from "../src/core/mercator.ts";
import { arrowSpacing, cumulativeDistances, routeArrows } from "../src/core/route-arrows.ts";
import { simplifiedIndices, simplifyImportance } from "../src/core/simplify.ts";
import { prng } from "./helpers.ts";

const WORLD: [
	number,
	number,
	number,
	number,
] = [
	Number.NEGATIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
	Number.POSITIVE_INFINITY,
	Number.POSITIVE_INFINITY,
];

interface Arrow {
	readonly x: number;
	readonly y: number;
	readonly rotation: number;
}

/** Arrows by number (k) */
function arrows(
	xs: Float64Array,
	ys: Float64Array,
	kept: readonly number[],
	spacing: number,
	box = WORLD,
	max = 1e9,
): Map<number, Arrow> {
	const cum = cumulativeDistances(xs, ys);
	const out = new Map<number, Arrow>();
	const count = routeArrows(xs, ys, cum, kept, spacing, box, max, (x, y, rotation, k) => {
		assert.ok(!out.has(k), `arrow ${k} twice`);
		out.set(k, {
			x,
			y,
			rotation,
		});
	});
	assert.equal(count, out.size);
	return out;
}

const all = (n: number): number[] =>
	Array.from(
		{
			length: n,
		},
		(_, i) => i,
	);

/** Simulated GPS track (one point per second, ~50 km/h, wandering heading), world coordinates */
function track(
	count: number,
	seed = 3,
): {
	xs: Float64Array;
	ys: Float64Array;
} {
	const rnd = prng(seed);
	const xs = new Float64Array(count);
	const ys = new Float64Array(count);
	let lng = 2.35;
	let lat = 48.85;
	let heading = 0.3;
	for (let i = 0; i < count; i++) {
		heading += (rnd() - 0.5) * 0.4;
		const step = 0.00013 * (0.5 + rnd());
		lng += Math.cos(heading) * step * 1.5;
		lat += Math.sin(heading) * step;
		xs[i] = lngX(lng);
		ys[i] = latY(lat);
	}
	return {
		xs,
		ys,
	};
}

describe("route arrows", () => {
	test("cumulative distances", () => {
		const d = cumulativeDistances(
			new Float64Array([
				0,
				3,
				3,
				3,
			]),
			new Float64Array([
				0,
				4,
				4,
				0,
			]),
		);
		assert.deepEqual(
			[
				...d,
			],
			[
				0,
				5,
				5,
				9,
			],
		);
		assert.equal(cumulativeDistances(new Float64Array(0), new Float64Array(0)).length, 0);
	});

	test("spacing of the whole zoom", () => {
		assert.equal(arrowSpacing(70, 14), 70 / (256 * 2 ** 14));
		assert.equal(arrowSpacing(70, 14.99), arrowSpacing(70, 14));
		assert.equal(arrowSpacing(70, 15), arrowSpacing(70, 14) / 2);
	});

	test("at the multiples of the spacing, none at the start", () => {
		const xs = new Float64Array([
			0,
			10,
		]);
		const ys = new Float64Array([
			0,
			0,
		]);
		const a = arrows(xs, ys, all(2), 3);
		assert.deepEqual(
			[
				...a.keys(),
			],
			[
				1,
				2,
				3,
			],
		);
		assert.deepEqual(
			[
				...a.values(),
			].map((p) => p.x),
			[
				3,
				6,
				9,
			],
		);
	});

	test("an arrow on a vertex belongs to the segment starting there", () => {
		// 2 segments of 4, spacing 2: arrows at 2, 4 (the vertex) and 6, not at the end (8)
		const xs = new Float64Array([
			0,
			4,
			4,
		]);
		const ys = new Float64Array([
			0,
			0,
			4,
		]);
		const a = arrows(xs, ys, all(3), 2);
		assert.deepEqual(
			[
				...a.keys(),
			],
			[
				1,
				2,
				3,
			],
		);
		const onVertex = a.get(2) as Arrow;
		assert.deepEqual(
			[
				onVertex.x,
				onVertex.y,
			],
			[
				4,
				0,
			],
		);
		// direction of the second segment (up)
		assert.equal(onVertex.rotation, Math.PI / 2);
	});

	test("duplicated points and max", () => {
		const xs = new Float64Array([
			0,
			0,
			10,
		]);
		const ys = new Float64Array([
			0,
			0,
			0,
		]);
		assert.equal(arrows(xs, ys, all(3), 1).size, 9);
		assert.equal(arrows(xs, ys, all(3), 1, WORLD, 4).size, 4);
		assert.equal(arrows(xs, ys, all(3), 0).size, 0);
	});

	test("distances measured on the full route, not on the simplified line", () => {
		// zigzag simplified to its end points: the arrows are spread by the distance on the route
		const xs = new Float64Array([
			0,
			1,
			2,
			3,
			4,
		]);
		const ys = new Float64Array([
			0,
			1,
			0,
			1,
			0,
		]);
		const a = arrows(
			xs,
			ys,
			[
				0,
				4,
			],
			Math.SQRT2,
		);
		assert.deepEqual(
			[
				...a.keys(),
			],
			[
				1,
				2,
				3,
			],
		);
		for (const [k, p] of a) {
			assert.ok(Math.abs(p.x - k) < 1e-12);
			assert.equal(p.y, 0);
		}
	});

	test("zooming in keeps every arrow in place and adds one between each pair", () => {
		const { xs, ys } = track(3000);
		const importance = simplifyImportance(xs, ys);
		let maxShift = 0;
		for (let z = 12; z < 19; z++) {
			const scale = 256 * 2 ** (z + 1);
			const at = (zoom: number): Map<number, Arrow> =>
				arrows(
					xs,
					ys,
					simplifiedIndices(importance, 0.5 / (256 * 2 ** zoom)),
					arrowSpacing(70, zoom),
				);
			const low = at(z);
			const high = at(z + 1);
			assert.ok(low.size > 10);
			// all the arrows of zoom z, plus one between each pair (and maybe one after the last)
			assert.ok(high.size >= 2 * low.size && high.size <= 2 * low.size + 1);
			for (const [k, p] of low) {
				const q = high.get(2 * k);
				assert.ok(q, `arrow ${k} of zoom ${z} missing at zoom ${z + 1}`);
				// only the simplified line under it changes: 0.5 px at zoom z (1 px at z + 1) plus 0.5 px
				// at z + 1 (5.1.1: 17 px on average, at every frame of the zoom animation)
				maxShift = Math.max(maxShift, Math.hypot(q.x - p.x, q.y - p.y) * scale);
			}
		}
		assert.ok(maxShift < 2, `arrows moved by ${maxShift.toFixed(2)} px`);
	});

	test("panning: the arrows of a box are the arrows of the whole route", () => {
		const { xs, ys } = track(3000);
		const kept = simplifiedIndices(simplifyImportance(xs, ys), 0.5 / (256 * 2 ** 16));
		const spacing = arrowSpacing(70, 16);
		const full = arrows(xs, ys, kept, spacing);
		const x0 = xs[1000] as number;
		const y0 = ys[1000] as number;
		const half = 300 / (256 * 2 ** 16);
		const part = arrows(xs, ys, kept, spacing, [
			x0 - half,
			y0 - half,
			x0 + half,
			y0 + half,
		]);
		assert.ok(part.size > 0 && part.size < full.size);
		for (const [k, p] of part) {
			assert.deepEqual(p, full.get(k));
		}
	});
});
