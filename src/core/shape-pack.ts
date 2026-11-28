/**
 * Geometry of the shapes, packed in GPU ready arrays (built in the worker, or on the main thread in
 * slices of a few ms).
 *
 * Polygons: vertices in world coordinates (float32 high + low parts), each ring closed by a copy of
 * its first vertex (the outlines are drawn as instances over consecutive vertices), filled with
 * triangles (fan for the convex rings, earcut otherwise).
 * Circles: center and radius in world units, drawn with a signed distance in the fragment shader.
 */

import type { KnPoint } from "../types.ts";
import { earcut } from "./earcut.ts";
import { latY, lngX } from "./mercator.ts";
import { EARTH_RADIUS } from "./route-stats.ts";
import type { KnShape } from "./shapes.ts";

export const KIND_CIRCLE = 0;
export const KIND_POLYGON = 1;

/** Floats per circle in PackedShapes.circ: x high, y high, x low, y low, world radius, shape */
export const CIRCLE_STRIDE = 6;

/** Shapes to build, packed by the main thread */
export interface ShapeInput {
	/** KIND_CIRCLE or KIND_POLYGON */
	readonly kinds: Uint8Array;
	/** longitude, latitude of the polygons vertices (rings without repeated first point) */
	readonly coords: Float64Array;
	/** first vertex of each shape in `coords` (count + 1 values) */
	readonly offsets: Uint32Array;
	/** longitude, latitude, radius (m) of each shape (circles only) */
	readonly circles: Float64Array;
}

/**
 * One pass over the shapes: flat arrays for the builder, and their world bbox (fit of the map
 * before the build)
 */
export function packShapeInput(shapes: readonly KnShape[]): {
	readonly input: ShapeInput;
	readonly minX: number;
	readonly minY: number;
	readonly maxX: number;
	readonly maxY: number;
} {
	const m = shapes.length;
	let vertices = 0;
	for (const s of shapes) {
		if (s.kind === "polygon") {
			vertices += s.ring.length;
		}
	}
	const kinds = new Uint8Array(m);
	const coords = new Float64Array(vertices * 2);
	const offsets = new Uint32Array(m + 1);
	const circles = new Float64Array(m * 3);
	let west = Number.POSITIVE_INFINITY;
	let south = Number.POSITIVE_INFINITY;
	let east = Number.NEGATIVE_INFINITY;
	let north = Number.NEGATIVE_INFINITY;
	let v = 0;
	for (let j = 0; j < m; j++) {
		const shape = shapes[j] as KnShape;
		offsets[j] = v;
		if (shape.kind === "circle") {
			kinds[j] = KIND_CIRCLE;
			circles[3 * j] = shape.x;
			circles[3 * j + 1] = shape.y;
			circles[3 * j + 2] = shape.radius;
			const d = (shape.radius / EARTH_RADIUS) * (180 / Math.PI);
			const dx = d / Math.max(0.01, Math.cos((shape.y * Math.PI) / 180));
			west = Math.min(west, shape.x - dx);
			east = Math.max(east, shape.x + dx);
			south = Math.min(south, shape.y - d);
			north = Math.max(north, shape.y + d);
			continue;
		}
		kinds[j] = KIND_POLYGON;
		const ring = shape.ring;
		let n = ring.length;
		const first = ring[0];
		const last = ring[n - 1];
		// a repeated first point: ignored (the rings are closed implicitly)
		if (n > 1 && first && last && first.x === last.x && first.y === last.y) {
			n--;
		}
		for (let i = 0; i < n; i++) {
			const p = ring[i] as KnPoint;
			coords[2 * v] = p.x;
			coords[2 * v + 1] = p.y;
			v++;
			if (p.x < west) {
				west = p.x;
			}
			if (p.x > east) {
				east = p.x;
			}
			if (p.y < south) {
				south = p.y;
			}
			if (p.y > north) {
				north = p.y;
			}
		}
	}
	offsets[m] = v;
	return {
		input: {
			kinds,
			coords: v * 2 === coords.length ? coords : coords.slice(0, v * 2),
			offsets,
			circles,
		},
		minX: lngX(west),
		minY: latY(Math.min(85.05, north)),
		maxX: lngX(east),
		maxY: latY(Math.max(-85.05, south)),
	};
}

/** Built shapes */
export interface PackedShapes {
	readonly count: number;
	readonly kinds: Uint8Array;
	/** polygons vertices: x high, y high, x low, y low (float32 parts of the world position) */
	readonly pos: Float32Array;
	/** shape index of each vertex */
	readonly ids: Float32Array;
	readonly vertexCount: number;
	/** fill triangles: vertex indices */
	readonly tris: Uint32Array;
	/** number of indices used in `tris` */
	readonly triCount: number;
	/** circles, CIRCLE_STRIDE floats each */
	readonly circ: Float32Array;
	readonly circleCount: number;
	/** per shape: first vertex and number of vertices (closing copy included) */
	readonly vStart: Uint32Array;
	readonly vCount: Uint32Array;
	/** per shape: first index and number of indices in `tris` */
	readonly iStart: Uint32Array;
	readonly iCount: Uint32Array;
	/** per shape: circle index in `circ`, -1 for a polygon */
	readonly cSlot: Int32Array;
	/** per shape: longitude, latitude, radius (m) of a circle */
	readonly geo: Float64Array;
	/** per shape: world bbox (min x, min y, max x, max y) */
	readonly bounds: Float64Array;
	/** per shape: area in world units² (the smallest of nested shapes wins the clicks) */
	readonly areas: Float64Array;
	/** per shape: world position of the label (NaN until computed, center of the circles) */
	readonly poles: Float64Array;
}

/** Every buffer of a pack (transfer between the worker and the main thread) */
export function packTransferables(p: PackedShapes): ArrayBuffer[] {
	return [
		p.kinds,
		p.pos,
		p.ids,
		p.tris,
		p.circ,
		p.vStart,
		p.vCount,
		p.iStart,
		p.iCount,
		p.cSlot,
		p.geo,
		p.bounds,
		p.areas,
		p.poles,
	].map((a) => a.buffer as ArrayBuffer);
}

type MutablePack = {
	-readonly [K in keyof PackedShapes]: PackedShapes[K];
};

function allocate(count: number, vertices: number, indices: number, circles: number): MutablePack {
	return {
		count,
		kinds: new Uint8Array(count),
		pos: new Float32Array(vertices * 4),
		ids: new Float32Array(vertices),
		vertexCount: vertices,
		tris: new Uint32Array(indices),
		triCount: 0,
		circ: new Float32Array(circles * CIRCLE_STRIDE),
		circleCount: circles,
		vStart: new Uint32Array(count),
		vCount: new Uint32Array(count),
		iStart: new Uint32Array(count),
		iCount: new Uint32Array(count),
		cSlot: new Int32Array(count),
		geo: new Float64Array(count * 3),
		bounds: new Float64Array(count * 4),
		areas: new Float64Array(count),
		poles: new Float64Array(count * 2).fill(Number.NaN),
	};
}

/** World position as float32 high + low parts */
function writePos(f: Float32Array, o: number, x: number, y: number): void {
	const hx = Math.fround(x);
	const hy = Math.fround(y);
	f[o] = hx;
	f[o + 1] = hy;
	f[o + 2] = x - hx;
	f[o + 3] = y - hy;
}

/**
 * Is a ring convex? (same turn everywhere and the x / y directions change at most twice: a star
 * polygon turns the same way but zigzags)
 */
function isConvex(c: Float64Array, n: number): boolean {
	let turn = 0;
	let xChanges = 0;
	let yChanges = 0;
	let sx = 0;
	let sy = 0;
	for (let i = 0; i <= n; i++) {
		const a = i % n;
		const b = (i + 1) % n;
		const d = (i + 2) % n;
		const dx = (c[2 * b] as number) - (c[2 * a] as number);
		const dy = (c[2 * b + 1] as number) - (c[2 * a + 1] as number);
		if (i < n) {
			const ex = (c[2 * d] as number) - (c[2 * b] as number);
			const ey = (c[2 * d + 1] as number) - (c[2 * b + 1] as number);
			const cross = dx * ey - dy * ex;
			if (cross !== 0) {
				const s = cross > 0 ? 1 : -1;
				if (turn === 0) {
					turn = s;
				} else if (s !== turn) {
					return false;
				}
			}
		}
		if (dx !== 0) {
			const s = dx > 0 ? 1 : -1;
			if (sx !== 0 && s !== sx) {
				xChanges++;
			}
			sx = s;
		}
		if (dy !== 0) {
			const s = dy > 0 ? 1 : -1;
			if (sy !== 0 && s !== sy) {
				yChanges++;
			}
			sy = s;
		}
	}
	return turn !== 0 && xChanges <= 2 && yChanges <= 2;
}

/** Builds a pack shape by shape: step() can stop at a deadline and resume */
export class ShapeBuilder {
	private readonly input: ShapeInput;
	private readonly out: MutablePack;
	/** ring in local coordinates (relative to its first vertex: better precision) */
	private local: Float64Array;
	private k = 0;
	private v = 0;
	private t = 0;
	private c = 0;

	constructor(input: ShapeInput) {
		this.input = input;
		const { kinds, offsets } = input;
		const count = kinds.length;
		let vertices = 0;
		let indices = 0;
		let circles = 0;
		let longest = 0;
		for (let k = 0; k < count; k++) {
			if (kinds[k] === KIND_CIRCLE) {
				circles++;
			} else {
				const n = (offsets[k + 1] as number) - (offsets[k] as number);
				if (n > 0) {
					vertices += n + 1;
				}
				if (n >= 3) {
					indices += 3 * (n - 2);
				}
				longest = Math.max(longest, n);
			}
		}
		this.out = allocate(count, vertices, indices, circles);
		this.local = new Float64Array(longest * 2);
	}

	/**
	 * Build the next shapes
	 * @param deadline stop after this time (performance.now()), Infinity to build everything
	 * @returns true when every shape is built
	 */
	step(deadline: number = Number.POSITIVE_INFINITY): boolean {
		const count = this.out.count;
		while (this.k < count) {
			if (this.input.kinds[this.k] === KIND_CIRCLE) {
				this.circle(this.k);
			} else {
				this.polygon(this.k);
			}
			this.k++;
			if ((this.k & 31) === 0 && performance.now() > deadline) {
				break;
			}
		}
		return this.k >= count;
	}

	/** The pack (once step() returned true) */
	result(): PackedShapes {
		this.out.triCount = this.t;
		return this.out;
	}

	private polygon(k: number): void {
		const { coords, offsets } = this.input;
		const o = this.out;
		const s = offsets[k] as number;
		const n = (offsets[k + 1] as number) - s;
		o.kinds[k] = KIND_POLYGON;
		o.cSlot[k] = -1;
		o.vStart[k] = this.v;
		o.iStart[k] = this.t;
		if (n === 0) {
			o.bounds.set(
				[
					Number.POSITIVE_INFINITY,
					Number.POSITIVE_INFINITY,
					Number.NEGATIVE_INFINITY,
					Number.NEGATIVE_INFINITY,
				],
				4 * k,
			);
			return;
		}

		const local = this.local;
		const x0 = lngX(coords[2 * s] as number);
		const y0 = latY(coords[2 * s + 1] as number);
		let minX = x0;
		let minY = y0;
		let maxX = x0;
		let maxY = y0;
		let twiceArea = 0;
		let px = 0;
		let py = 0;
		for (let i = 0; i < n; i++) {
			const x = lngX(coords[2 * (s + i)] as number);
			const y = latY(coords[2 * (s + i) + 1] as number);
			writePos(o.pos, (this.v + i) * 4, x, y);
			o.ids[this.v + i] = k;
			const lx = x - x0;
			const ly = y - y0;
			local[2 * i] = lx;
			local[2 * i + 1] = ly;
			twiceArea += px * ly - lx * py;
			px = lx;
			py = ly;
			minX = Math.min(minX, x);
			minY = Math.min(minY, y);
			maxX = Math.max(maxX, x);
			maxY = Math.max(maxY, y);
		}
		// closing vertex (the first one)
		o.pos.copyWithin((this.v + n) * 4, this.v * 4, this.v * 4 + 4);
		o.ids[this.v + n] = k;
		o.vCount[k] = n + 1;
		o.bounds[4 * k] = minX;
		o.bounds[4 * k + 1] = minY;
		o.bounds[4 * k + 2] = maxX;
		o.bounds[4 * k + 3] = maxY;
		o.areas[k] = Math.abs(twiceArea) / 2;

		// fill
		let written = 0;
		if (n >= 3) {
			if (isConvex(local, n)) {
				const tris = o.tris;
				const base = this.v;
				for (let i = 1; i < n - 1; i++) {
					tris[this.t + written] = base;
					tris[this.t + written + 1] = base + i;
					tris[this.t + written + 2] = base + i + 1;
					written += 3;
				}
			} else {
				written = earcut(local, n, o.tris, this.t, this.v);
			}
		}
		o.iCount[k] = written;
		this.t += written;
		this.v += n + 1;
	}

	private circle(k: number): void {
		const o = this.out;
		const g = this.input.circles;
		const lng = g[3 * k] as number;
		const lat = g[3 * k + 1] as number;
		const radius = Math.max(0, g[3 * k + 2] as number);
		const x = lngX(lng);
		const y = latY(lat);
		// world units per meter at this latitude (the world is 2 pi R wide at the equator)
		const cos = Math.max(1e-6, Math.cos((lat * Math.PI) / 180));
		const r = radius / (2 * Math.PI * EARTH_RADIUS * cos);
		const slot = this.c++;
		const c = slot * CIRCLE_STRIDE;
		writePos(o.circ, c, x, y);
		o.circ[c + 4] = r;
		o.circ[c + 5] = k;

		o.kinds[k] = KIND_CIRCLE;
		o.cSlot[k] = slot;
		o.vStart[k] = this.v;
		o.iStart[k] = this.t;
		o.geo[3 * k] = lng;
		o.geo[3 * k + 1] = lat;
		o.geo[3 * k + 2] = radius;
		// the mercator scale grows with the latitude: north / south extents from the latitudes
		const dLat = (radius / EARTH_RADIUS) * (180 / Math.PI);
		o.bounds[4 * k] = x - r * 1.01;
		o.bounds[4 * k + 1] = latY(Math.min(89.9, lat + dLat));
		o.bounds[4 * k + 2] = x + r * 1.01;
		o.bounds[4 * k + 3] = latY(Math.max(-89.9, lat - dLat));
		o.areas[k] = Math.PI * r * r;
		o.poles[2 * k] = x;
		o.poles[2 * k + 1] = y;
	}
}

/** Build every shape at once (worker) */
export function buildShapes(input: ShapeInput): PackedShapes {
	const b = new ShapeBuilder(input);
	b.step();
	return b.result();
}

/**
 * Copy shapes of several packs into a new one (reload with some shapes already built)
 * @param sources pack of each shape
 * @param indices index of each shape in its pack
 */
export class ShapeAssembler {
	private readonly sources: readonly PackedShapes[];
	private readonly indices: Int32Array;
	private readonly out: MutablePack;
	private k = 0;
	private v = 0;
	private t = 0;
	private c = 0;

	constructor(sources: readonly PackedShapes[], indices: Int32Array) {
		this.sources = sources;
		this.indices = indices;
		const count = sources.length;
		let vertices = 0;
		let tris = 0;
		let circles = 0;
		for (let k = 0; k < count; k++) {
			const p = sources[k] as PackedShapes;
			const j = indices[k] as number;
			vertices += p.vCount[j] as number;
			tris += p.iCount[j] as number;
			if ((p.cSlot[j] as number) >= 0) {
				circles++;
			}
		}
		this.out = allocate(count, vertices, tris, circles);
	}

	/** Same contract as ShapeBuilder.step() */
	step(deadline: number = Number.POSITIVE_INFINITY): boolean {
		const o = this.out;
		const count = o.count;
		while (this.k < count) {
			const k = this.k;
			const p = this.sources[k] as PackedShapes;
			const j = this.indices[k] as number;
			o.kinds[k] = p.kinds[j] as number;

			const vs = p.vStart[j] as number;
			const vc = p.vCount[j] as number;
			o.vStart[k] = this.v;
			o.vCount[k] = vc;
			if (vc > 0) {
				o.pos.set(p.pos.subarray(vs * 4, (vs + vc) * 4), this.v * 4);
				o.ids.fill(k, this.v, this.v + vc);
			}

			const is = p.iStart[j] as number;
			const ic = p.iCount[j] as number;
			o.iStart[k] = this.t;
			o.iCount[k] = ic;
			const delta = this.v - vs;
			for (let i = 0; i < ic; i++) {
				o.tris[this.t + i] = (p.tris[is + i] as number) + delta;
			}

			const cs = p.cSlot[j] as number;
			if (cs >= 0) {
				const c = this.c * CIRCLE_STRIDE;
				o.circ.set(p.circ.subarray(cs * CIRCLE_STRIDE, cs * CIRCLE_STRIDE + 5), c);
				o.circ[c + 5] = k;
				o.cSlot[k] = this.c++;
			} else {
				o.cSlot[k] = -1;
			}

			o.geo.set(p.geo.subarray(3 * j, 3 * j + 3), 3 * k);
			o.bounds.set(p.bounds.subarray(4 * j, 4 * j + 4), 4 * k);
			o.poles.set(p.poles.subarray(2 * j, 2 * j + 2), 2 * k);
			o.areas[k] = p.areas[j] as number;

			this.v += vc;
			this.t += ic;
			this.k++;
			if ((this.k & 63) === 0 && performance.now() > deadline) {
				break;
			}
		}
		return this.k >= count;
	}

	result(): PackedShapes {
		this.out.triCount = this.t;
		return this.out;
	}
}

/** Let the browser handle the events and paint between two slices of work */
export function yieldToMain(): Promise<void> {
	const scheduler = (
		globalThis as {
			scheduler?: {
				yield?: () => Promise<void>;
			};
		}
	).scheduler;
	if (typeof scheduler?.yield === "function") {
		return scheduler.yield();
	}
	if (typeof document !== "undefined" && typeof MessageChannel !== "undefined") {
		// a message is not throttled like a nested setTimeout (4 ms)
		return new Promise((resolve) => {
			const ch = new MessageChannel();
			ch.port1.onmessage = () => {
				ch.port1.close();
				resolve();
			};
			ch.port2.postMessage(null);
		});
	}
	return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Run a step() based task in slices on the main thread
 * @param slice duration of a slice in ms
 * @param cancelled checked between the slices: stops the task (returns false)
 * @returns true when the task is done
 */
export async function runSliced(
	task: {
		step(deadline: number): boolean;
	},
	slice = 8,
	cancelled: () => boolean = () => false,
): Promise<boolean> {
	for (;;) {
		if (task.step(performance.now() + slice)) {
			return true;
		}
		await yieldToMain();
		if (cancelled()) {
			return false;
		}
	}
}
