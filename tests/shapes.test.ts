import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { earcut } from "../src/core/earcut.ts";
import { latY, lngX } from "../src/core/mercator.ts";
import { EARTH_RADIUS, haversine } from "../src/core/route-stats.ts";
import {
	buildShapes,
	KIND_CIRCLE,
	KIND_POLYGON,
	type PackedShapes,
	packShapeInput,
	runSliced,
	ShapeAssembler,
	ShapeBuilder,
} from "../src/core/shape-pack.ts";
import {
	circleToRing,
	type KnShape,
	pointInRing,
	ringArea,
	ringSelfIntersects,
	shapeBounds,
	shapeContains,
} from "../src/core/shapes.ts";
import type { KnPoint } from "../src/types.ts";
import { resultTransferables, runTask } from "../src/worker/protocol.ts";
import { prng } from "./helpers.ts";

const pts = (...coords: number[]): KnPoint[] => {
	const out: KnPoint[] = [];
	for (let i = 0; i < coords.length; i += 2) {
		out.push({
			x: coords[i] as number,
			y: coords[i + 1] as number,
		});
	}
	return out;
};

/** Star polygon (simple, concave) with random radii */
function star(n: number, seed: number, cx = 2.35, cy = 48.85, size = 0.05): KnPoint[] {
	const rnd = prng(seed);
	return Array.from(
		{
			length: n,
		},
		(_, i) => {
			const a = (2 * Math.PI * i) / n;
			const r = size * (0.3 + rnd() * 0.7);
			return {
				x: cx + r * Math.cos(a),
				y: cy + r * Math.sin(a) * 0.7,
			};
		},
	);
}

/** Absolute area of a ring (shoelace) on flat coordinates */
function flatArea(c: ArrayLike<number>, n: number): number {
	let s = 0;
	for (let i = 0, j = n - 1; i < n; j = i++) {
		s +=
			(c[2 * j] as number) * (c[2 * i + 1] as number) -
			(c[2 * i] as number) * (c[2 * j + 1] as number);
	}
	return Math.abs(s) / 2;
}

function trianglesArea(c: ArrayLike<number>, tris: Uint32Array, count: number): number {
	let s = 0;
	for (let t = 0; t < count; t += 3) {
		const a = tris[t] as number;
		const b = tris[t + 1] as number;
		const d = tris[t + 2] as number;
		const ax = c[2 * a] as number;
		const ay = c[2 * a + 1] as number;
		s += Math.abs(
			((c[2 * b] as number) - ax) * ((c[2 * d + 1] as number) - ay) -
				((c[2 * d] as number) - ax) * ((c[2 * b + 1] as number) - ay),
		);
	}
	return s / 2;
}

describe("shapes helpers", () => {
	const square = pts(0, 0, 1, 0, 1, 1, 0, 1);
	// C shape: the center is outside
	const c = pts(0, 0, 3, 0, 3, 1, 1, 1, 1, 2, 3, 2, 3, 3, 0, 3);

	test("pointInRing", () => {
		assert.equal(pointInRing(pts(0.5, 0.5)[0] as KnPoint, square), true);
		assert.equal(pointInRing(pts(1.5, 0.5)[0] as KnPoint, square), false);
		assert.equal(pointInRing(pts(0.5, 1.5)[0] as KnPoint, c), true);
		assert.equal(pointInRing(pts(2, 1.5)[0] as KnPoint, c), false);
		// repeated first point
		assert.equal(
			pointInRing(pts(0.5, 0.5)[0] as KnPoint, [
				...square,
				square[0] as KnPoint,
			]),
			true,
		);
		assert.equal(pointInRing(pts(0.5, 0.5)[0] as KnPoint, pts(0, 0, 1, 1)), false);
	});

	test("shapeContains", () => {
		const circle: KnShape = {
			kind: "circle",
			x: 2.35,
			y: 48.85,
			radius: 500,
		};
		// ~499 m and ~501 m north (1 degree of latitude = R * pi / 180 m)
		const m = 180 / (Math.PI * EARTH_RADIUS);
		assert.equal(
			shapeContains(circle, {
				x: 2.35,
				y: 48.85 + 499 * m,
			}),
			true,
		);
		assert.equal(
			shapeContains(circle, {
				x: 2.35,
				y: 48.85 + 501 * m,
			}),
			false,
		);
		assert.equal(
			shapeContains(
				{
					kind: "polygon",
					ring: square,
				},
				{
					x: 0.25,
					y: 0.75,
				},
			),
			true,
		);
	});

	test("shapeBounds", () => {
		const b = shapeBounds({
			kind: "circle",
			x: 2.35,
			y: 48.85,
			radius: 1000,
		});
		assert.ok(b);
		// north and east edges at 1000 m from the center
		assert.ok(Math.abs(haversine(2.35, 48.85, 2.35, b.north) - 1000) < 0.01);
		assert.ok(Math.abs(b.east - 2.35 - (2.35 - b.west)) < 1e-12);
		// the widest point of the circle is at its east edge
		for (const p of circleToRing(
			{
				x: 2.35,
				y: 48.85,
				radius: 1000,
			},
			360,
		)) {
			assert.ok(p.x <= b.east + 1e-9 && p.x >= b.west - 1e-9);
			assert.ok(p.y <= b.north + 1e-9 && p.y >= b.south - 1e-9);
		}

		assert.deepEqual(
			shapeBounds([
				{
					kind: "polygon",
					ring: c,
				},
				{
					kind: "polygon",
					ring: pts(-1, 5),
				},
			]),
			{
				west: -1,
				south: 0,
				east: 3,
				north: 5,
			},
		);
		assert.equal(shapeBounds([]), null);
		// a pole inside the circle
		assert.deepEqual(
			shapeBounds({
				kind: "circle",
				x: 0,
				y: 89.99,
				radius: 5000,
			})?.west,
			-180,
		);
	});

	test("circleToRing", () => {
		const circle = {
			x: -73.98,
			y: 40.75,
			radius: 350,
		};
		const ring = circleToRing(circle, 32);
		assert.equal(ring.length, 32);
		for (const p of ring) {
			assert.ok(Math.abs(haversine(circle.x, circle.y, p.x, p.y) - 350) < 1e-6);
		}
		// first point north, then clockwise (east)
		assert.ok((ring[0] as KnPoint).y > circle.y);
		assert.ok((ring[8] as KnPoint).x > circle.x);
		// antimeridian: longitudes stay in [-180, 180]
		for (const p of circleToRing({
			x: 179.999,
			y: 0,
			radius: 1000,
		})) {
			assert.ok(p.x >= -180 && p.x <= 180);
		}
	});

	test("ringArea", () => {
		// lat / lng rectangle: exact R² Δλ (sin φ2 - sin φ1)
		const expected = EARTH_RADIUS ** 2 * (Math.PI / 180) * Math.sin(Math.PI / 180);
		assert.ok(Math.abs(ringArea(square) - expected) / expected < 1e-12);
		// orientation does not matter
		assert.ok(
			Math.abs(
				ringArea(
					[
						...square,
					].reverse(),
				) - expected,
			) /
				expected <
				1e-12,
		);
		// circle of 1 km: pi r²
		const disk = ringArea(
			circleToRing(
				{
					x: 2.35,
					y: 48.85,
					radius: 1000,
				},
				720,
			),
		);
		assert.ok(Math.abs(disk - Math.PI * 1e6) / (Math.PI * 1e6) < 1e-3);
		assert.equal(ringArea(pts(0, 0, 1, 1)), 0);
	});

	test("ringSelfIntersects", () => {
		assert.equal(ringSelfIntersects(square), false);
		assert.equal(ringSelfIntersects(c), false);
		assert.equal(ringSelfIntersects(pts(0, 0, 1, 0, 0, 1)), false);
		// bow tie
		assert.equal(ringSelfIntersects(pts(0, 0, 1, 1, 1, 0, 0, 1)), true);
		// a vertex touching another edge
		assert.equal(ringSelfIntersects(pts(0, 0, 2, 0, 1, 1, 2, 2, 0, 2, 1, 0)), true);
		// duplicates and repeated first point are not intersections
		assert.equal(ringSelfIntersects(pts(0, 0, 1, 0, 1, 0, 1, 1, 0, 1, 0, 0)), false);
		// degenerated
		assert.equal(ringSelfIntersects(pts(0, 0, 1, 1)), true);
		assert.equal(ringSelfIntersects(pts(0, 0, 1, 1, 0, 0)), true);
		// big simple polygon vs the same with two swapped vertices
		const s = star(500, 3);
		assert.equal(ringSelfIntersects(s), false);
		const t = [
			...s,
		];
		[t[10], t[250]] = [
			t[250] as KnPoint,
			t[10] as KnPoint,
		];
		assert.equal(ringSelfIntersects(t), true);
	});
});

describe("earcut", () => {
	test("covers the polygon exactly", () => {
		for (const n of [
			3,
			4,
			7,
			50,
			81,
			300,
			2000,
		]) {
			const ring = star(n, n);
			const coords = new Float64Array(n * 2);
			ring.forEach((p, i) => {
				coords[2 * i] = p.x;
				coords[2 * i + 1] = p.y;
			});
			const out = new Uint32Array(3 * (n - 2));
			const count = earcut(coords, n, out);
			assert.equal(count, 3 * (n - 2), `n = ${n}`);
			const a = flatArea(coords, n);
			assert.ok(Math.abs(trianglesArea(coords, out, count) - a) / a < 1e-9, `n = ${n}`);
			for (let i = 0; i < count; i++) {
				assert.ok((out[i] as number) < n);
			}
		}
	});

	test("concave C shape, offset and base", () => {
		const coords = new Float64Array([
			0,
			0,
			3,
			0,
			3,
			1,
			1,
			1,
			1,
			2,
			3,
			2,
			3,
			3,
			0,
			3,
		]);
		const out = new Uint32Array(5 + 18);
		const count = earcut(coords, 8, out, 5, 100);
		assert.equal(count, 18);
		const local = Uint32Array.from(out.subarray(5, 5 + count), (v) => v - 100);
		assert.equal(trianglesArea(coords, local, count), 7);
	});

	test("degenerated input", () => {
		const out = new Uint32Array(9);
		assert.equal(
			earcut(
				new Float64Array([
					0,
					0,
					1,
					1,
				]),
				2,
				out,
			),
			0,
		);
		// collinear
		assert.equal(
			earcut(
				new Float64Array([
					0,
					0,
					1,
					0,
					2,
					0,
				]),
				3,
				out,
			),
			0,
		);
	});
});

describe("shape pack", () => {
	const shapes: KnShape[] = [
		{
			kind: "polygon",
			ring: pts(2.3, 48.8, 2.4, 48.8, 2.4, 48.9, 2.3, 48.9, 2.3, 48.8),
		},
		{
			kind: "circle",
			x: 2.35,
			y: 48.85,
			radius: 800,
		},
		{
			kind: "polygon",
			ring: star(120, 9),
		},
		{
			kind: "polygon",
			ring: [],
		},
		{
			kind: "circle",
			x: -0.58,
			y: 44.84,
			radius: 2500,
		},
	];

	const check = (p: PackedShapes): void => {
		assert.equal(p.count, shapes.length);
		assert.deepEqual(
			[
				...p.kinds,
			],
			[
				KIND_POLYGON,
				KIND_CIRCLE,
				KIND_POLYGON,
				KIND_POLYGON,
				KIND_CIRCLE,
			],
		);
		// square: repeated first point dropped, ring closed by a copy of its first vertex, convex fan
		assert.equal(p.vCount[0], 5);
		assert.equal(p.iCount[0], 6);
		assert.equal(p.vCount[2], 121);
		assert.equal(p.iCount[2], 3 * 118);
		assert.equal(p.vCount[3], 0);
		assert.equal(p.circleCount, 2);
		assert.equal(p.vertexCount, 5 + 121);
		assert.equal(p.triCount, 6 + 3 * 118);
		for (let k = 0; k < p.count; k++) {
			const s = p.vStart[k] as number;
			const n = p.vCount[k] as number;
			for (let i = s; i < s + n; i++) {
				assert.equal(p.ids[i], k);
			}
			if (n > 0) {
				// closing vertex
				assert.deepEqual(
					[
						...p.pos.subarray(4 * (s + n - 1), 4 * (s + n)),
					],
					[
						...p.pos.subarray(4 * s, 4 * s + 4),
					],
				);
			}
			const is = p.iStart[k] as number;
			for (let i = is; i < is + (p.iCount[k] as number); i++) {
				const v = p.tris[i] as number;
				assert.ok(v >= s && v < s + n - 1);
			}
		}
		// world position of the first vertex: high + low parts
		assert.ok(Math.abs((p.pos[0] as number) + (p.pos[2] as number) - lngX(2.3)) < 1e-15);
		assert.ok(Math.abs((p.pos[1] as number) + (p.pos[3] as number) - latY(48.8)) < 1e-15);
		// bounds of the square
		assert.ok(Math.abs((p.bounds[0] as number) - lngX(2.3)) < 1e-15);
		assert.ok(Math.abs((p.bounds[1] as number) - latY(48.9)) < 1e-15);
		// circles
		assert.equal(p.cSlot[0], -1);
		assert.equal(p.cSlot[1], 0);
		assert.equal(p.cSlot[4], 1);
		assert.equal(p.circ[5], 1);
		assert.equal(p.circ[11], 4);
		assert.deepEqual(
			[
				...p.geo.subarray(3, 6),
			],
			[
				2.35,
				48.85,
				800,
			],
		);
		// 800 m in world units at 48.85°
		const r = p.circ[4] as number;
		const expected = 800 / (2 * Math.PI * EARTH_RADIUS * Math.cos((48.85 * Math.PI) / 180));
		assert.ok(Math.abs(r - expected) / expected < 1e-6);
		// nested: the circle is smaller than the square
		assert.ok((p.areas[1] as number) < (p.areas[0] as number));
		assert.ok(Number.isNaN(p.poles[0] as number));
		assert.ok(Math.abs((p.poles[2] as number) - lngX(2.35)) < 1e-15);
	};

	test("buildShapes", () => {
		check(buildShapes(packShapeInput(shapes).input));
	});

	test("in slices", async () => {
		const builder = new ShapeBuilder(packShapeInput(shapes).input);
		// deadline in the past: stops after each batch of shapes
		assert.equal(builder.step(0), true);
		check(builder.result());

		const many: KnShape[] = Array.from(
			{
				length: 500,
			},
			(_, i) => ({
				kind: "polygon",
				ring: star(40, i, 2 + (i % 20) * 0.2, 45 + Math.floor(i / 20) * 0.2),
			}),
		);
		const sliced = new ShapeBuilder(packShapeInput(many).input);
		let steps = 0;
		while (!sliced.step(0)) {
			steps++;
		}
		assert.ok(steps > 1);
		assert.deepEqual(sliced.result().tris, buildShapes(packShapeInput(many).input).tris);

		const again = new ShapeBuilder(packShapeInput(many).input);
		assert.equal(await runSliced(again, 1), true);
		assert.deepEqual(again.result().pos, sliced.result().pos);
	});

	test("packShapeInput bbox", () => {
		const { minX, minY, maxX, maxY } = packShapeInput(shapes);
		assert.ok(minX <= lngX(-0.58));
		assert.ok(maxX >= lngX(2.4));
		assert.ok(minY <= latY(48.9));
		assert.ok(maxY >= latY(44.84));
	});

	test("ShapeAssembler: reordered and mixed packs", () => {
		const a = buildShapes(packShapeInput(shapes).input);
		const extra: KnShape[] = [
			{
				kind: "polygon",
				ring: star(10, 77),
			},
		];
		const b = buildShapes(packShapeInput(extra).input);
		// new order: extra, then the shapes reversed
		const sources = [
			b,
			a,
			a,
			a,
			a,
			a,
		];
		const indices = Int32Array.from([
			0,
			4,
			3,
			2,
			1,
			0,
		]);
		const asm = new ShapeAssembler(sources, indices);
		assert.equal(asm.step(), true);
		const p = asm.result();
		const fresh = buildShapes(
			packShapeInput([
				...extra,
				...[
					...shapes,
				].reverse(),
			]).input,
		);
		for (const key of [
			"kinds",
			"pos",
			"ids",
			"tris",
			"circ",
			"vStart",
			"vCount",
			"iStart",
			"iCount",
			"cSlot",
			"geo",
			"bounds",
			"areas",
		] as const) {
			assert.deepEqual(p[key], fresh[key], key);
		}
		assert.equal(p.triCount, fresh.triCount);
	});

	test("worker task", () => {
		const result = runTask({
			type: "shapes",
			input: packShapeInput(shapes).input,
		});
		assert.equal(result.type, "shapes");
		if (result.type === "shapes") {
			check(result.shapes);
			const buffers = resultTransferables(result);
			assert.equal(new Set(buffers).size, buffers.length);
		}
	});
});
