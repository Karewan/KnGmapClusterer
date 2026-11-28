/**
 * Shapes: circles and polygons, and their helpers.
 *
 * Conventions shared with KnShapeLayer:
 * - circles: radius in meters on the ground, inside = haversine distance to the center <= radius,
 * - polygons: straight edges on the map (web mercator, like a google.maps.Polygon with
 *   geodesic: false), ring closed implicitly (a repeated first point is ignored), even-odd rule.
 */

import type { KnPoint } from "../types.ts";
import { latY, lngX } from "./mercator.ts";
import { EARTH_RADIUS, haversine } from "./route-stats.ts";

/** A circle: center (x = longitude, y = latitude) and radius in meters */
export interface KnCircleShape {
	readonly kind: "circle";
	readonly x: number;
	readonly y: number;
	/** radius in meters */
	readonly radius: number;
}

/** A polygon: one ring of vertices (x = longitude, y = latitude), closed implicitly */
export interface KnPolygonShape {
	readonly kind: "polygon";
	readonly ring: readonly KnPoint[];
}

export type KnShape = KnCircleShape | KnPolygonShape;

/** Geographic bounds (same fields as google.maps.LatLngBoundsLiteral) */
export interface KnBounds {
	readonly west: number;
	readonly south: number;
	readonly east: number;
	readonly north: number;
}

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

/** Number of vertices of a ring, without the repeated first point */
function ringLength(ring: readonly KnPoint[]): number {
	let n = ring.length;
	const first = ring[0];
	const last = ring[n - 1];
	if (n > 1 && first && last && first.x === last.x && first.y === last.y) {
		n--;
	}
	return n;
}

/**
 * Is a point inside a ring? (even-odd rule, straight edges on the map)
 * @param point x = longitude, y = latitude
 */
export function pointInRing(point: KnPoint, ring: readonly KnPoint[]): boolean {
	const n = ringLength(ring);
	if (n < 3) {
		return false;
	}
	// mercator x is linear in longitude: only the latitudes need the projection
	const x = point.x;
	const y = latY(point.y);
	let inside = false;
	let a = ring[n - 1] as KnPoint;
	let ay = latY(a.y);
	for (let i = 0; i < n; i++) {
		const b = ring[i] as KnPoint;
		const by = latY(b.y);
		if (ay > y !== by > y && x < ((b.x - a.x) * (y - ay)) / (by - ay) + a.x) {
			inside = !inside;
		}
		a = b;
		ay = by;
	}
	return inside;
}

/**
 * Is a point inside a shape?
 * Circle: haversine distance to the center <= radius. Polygon: see pointInRing().
 */
export function shapeContains(shape: KnShape, point: KnPoint): boolean {
	if (shape.kind === "circle") {
		return haversine(shape.x, shape.y, point.x, point.y) <= shape.radius;
	}
	return pointInRing(point, shape.ring);
}

/** Bounds of a circle (exact extent of the circle on the sphere) */
function circleBounds(c: KnCircleShape): KnBounds {
	const d = c.radius / EARTH_RADIUS;
	const north = c.y + d * DEG;
	const south = c.y - d * DEG;
	if (north >= 90 || south <= -90) {
		// a pole inside the circle: every longitude
		return {
			west: -180,
			south: Math.max(-90, south),
			east: 180,
			north: Math.min(90, north),
		};
	}
	const dLng = Math.asin(Math.min(1, Math.sin(d) / Math.cos(c.y * RAD))) * DEG;
	return {
		west: c.x - dLng,
		south,
		east: c.x + dLng,
		north,
	};
}

/**
 * Bounds of one or several shapes
 * @returns null when there is no vertex
 */
export function shapeBounds(shapes: KnShape | readonly KnShape[]): KnBounds | null {
	const list: readonly KnShape[] = Array.isArray(shapes)
		? shapes
		: [
				shapes as KnShape,
			];
	let west = Number.POSITIVE_INFINITY;
	let south = Number.POSITIVE_INFINITY;
	let east = Number.NEGATIVE_INFINITY;
	let north = Number.NEGATIVE_INFINITY;
	for (const s of list) {
		if (s.kind === "circle") {
			const b = circleBounds(s);
			west = Math.min(west, b.west);
			south = Math.min(south, b.south);
			east = Math.max(east, b.east);
			north = Math.max(north, b.north);
		} else {
			for (const p of s.ring) {
				west = Math.min(west, p.x);
				south = Math.min(south, p.y);
				east = Math.max(east, p.x);
				north = Math.max(north, p.y);
			}
		}
	}
	return west <= east
		? {
				west,
				south,
				east,
				north,
			}
		: null;
}

/**
 * Polygon approximating a circle: points at `radius` meters from the center (great circle
 * distance), clockwise from the north
 * @param segments number of vertices (default 64)
 */
export function circleToRing(
	circle: {
		readonly x: number;
		readonly y: number;
		readonly radius: number;
	},
	segments = 64,
): KnPoint[] {
	const n = Math.max(3, Math.round(segments));
	const d = circle.radius / EARTH_RADIUS;
	const lat1 = circle.y * RAD;
	const lng1 = circle.x * RAD;
	const sinLat1 = Math.sin(lat1);
	const cosLat1 = Math.cos(lat1);
	const sinD = Math.sin(d);
	const cosD = Math.cos(d);
	const ring: KnPoint[] = [];
	for (let i = 0; i < n; i++) {
		const bearing = (2 * Math.PI * i) / n;
		const sinLat2 = sinLat1 * cosD + cosLat1 * sinD * Math.cos(bearing);
		const lat2 = Math.asin(Math.max(-1, Math.min(1, sinLat2)));
		const lng2 =
			lng1 + Math.atan2(Math.sin(bearing) * sinD * cosLat1, cosD - sinLat1 * Math.sin(lat2));
		ring.push({
			x: ((((lng2 * DEG + 180) % 360) + 360) % 360) - 180,
			y: lat2 * DEG,
		});
	}
	return ring;
}

/**
 * Area of a ring on the sphere, in m² (Chamberlain & Duquette, "Some algorithms for polygons on a
 * sphere", as in turf.js)
 */
export function ringArea(ring: readonly KnPoint[]): number {
	const n = ringLength(ring);
	if (n < 3) {
		return 0;
	}
	let total = 0;
	for (let i = 0; i < n; i++) {
		const a = ring[i] as KnPoint;
		const b = ring[(i + 1) % n] as KnPoint;
		const c = ring[(i + 2) % n] as KnPoint;
		total += (c.x - a.x) * RAD * Math.sin(b.y * RAD);
	}
	return Math.abs((total * EARTH_RADIUS * EARTH_RADIUS) / 2);
}

/** Orientation of the triangle (a, b, c): 1, -1 or 0 (collinear) */
function orient(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
	const v = (by - ay) * (cx - bx) - (bx - ax) * (cy - by);
	return v > 0 ? 1 : v < 0 ? -1 : 0;
}

/** For collinear points, is q on the segment pr? */
function onSegment(
	px: number,
	py: number,
	qx: number,
	qy: number,
	rx: number,
	ry: number,
): boolean {
	return (
		qx <= Math.max(px, rx) &&
		qx >= Math.min(px, rx) &&
		qy <= Math.max(py, ry) &&
		qy >= Math.min(py, ry)
	);
}

/**
 * Does a ring cross or touch itself? (edges not sharing a vertex that intersect or touch).
 * A ring with less than 3 distinct vertices is degenerated: true.
 */
export function ringSelfIntersects(ring: readonly KnPoint[]): boolean {
	// distinct consecutive vertices, mercator coordinates
	const xs: number[] = [];
	const ys: number[] = [];
	const len = ringLength(ring);
	for (let i = 0; i < len; i++) {
		const p = ring[i] as KnPoint;
		const x = lngX(p.x);
		const y = latY(p.y);
		const k = xs.length - 1;
		if (k < 0 || xs[k] !== x || ys[k] !== y) {
			xs.push(x);
			ys.push(y);
		}
	}
	while (xs.length > 1 && xs[0] === xs[xs.length - 1] && ys[0] === ys[ys.length - 1]) {
		xs.pop();
		ys.pop();
	}
	const n = xs.length;
	if (n < 3) {
		return true;
	}

	// sweep on x: edges sorted by their min x, only the overlapping ones are compared
	const order = Array.from(
		{
			length: n,
		},
		(_, i) => i,
	);
	const minX = (i: number): number => Math.min(xs[i] as number, xs[(i + 1) % n] as number);
	const maxX = (i: number): number => Math.max(xs[i] as number, xs[(i + 1) % n] as number);
	order.sort((a, b) => minX(a) - minX(b));

	for (let s = 0; s < n; s++) {
		const i = order[s] as number;
		const i1 = (i + 1) % n;
		const ax = xs[i] as number;
		const ay = ys[i] as number;
		const bx = xs[i1] as number;
		const by = ys[i1] as number;
		const right = maxX(i);
		for (let u = s + 1; u < n; u++) {
			const j = order[u] as number;
			if (minX(j) > right) {
				break;
			}
			const j1 = (j + 1) % n;
			// adjacent edges share a vertex
			if (j === i1 || j1 === i) {
				continue;
			}
			const cx = xs[j] as number;
			const cy = ys[j] as number;
			const dx = xs[j1] as number;
			const dy = ys[j1] as number;
			if (Math.max(cy, dy) < Math.min(ay, by) || Math.min(cy, dy) > Math.max(ay, by)) {
				continue;
			}
			const o1 = orient(ax, ay, bx, by, cx, cy);
			const o2 = orient(ax, ay, bx, by, dx, dy);
			const o3 = orient(cx, cy, dx, dy, ax, ay);
			const o4 = orient(cx, cy, dx, dy, bx, by);
			if (
				(o1 !== o2 && o3 !== o4) ||
				(o1 === 0 && onSegment(ax, ay, cx, cy, bx, by)) ||
				(o2 === 0 && onSegment(ax, ay, dx, dy, bx, by)) ||
				(o3 === 0 && onSegment(cx, cy, ax, ay, dx, dy)) ||
				(o4 === 0 && onSegment(cx, cy, bx, by, dx, dy))
			) {
				return true;
			}
		}
	}
	return false;
}
