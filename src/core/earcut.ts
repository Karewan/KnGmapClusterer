/**
 * Polygon triangulation by ear slicing, with a z-order curve hash for the big polygons.
 * Port of github.com/mapbox/earcut v3 without holes (ISC License, Copyright (c) 2024 Mapbox).
 */

interface Node {
	/** vertex index */
	readonly i: number;
	readonly x: number;
	readonly y: number;
	prev: Node;
	next: Node;
	/** z-order curve value */
	z: number;
	prevZ: Node | null;
	nextZ: Node | null;
}

/** Output of the triangles: indices written in `out` from `pos`, `base` added */
interface Sink {
	readonly out: Uint32Array;
	readonly base: number;
	pos: number;
}

function emit(s: Sink, a: Node, b: Node, c: Node): void {
	s.out[s.pos] = s.base + a.i;
	s.out[s.pos + 1] = s.base + b.i;
	s.out[s.pos + 2] = s.base + c.i;
	s.pos += 3;
}

/**
 * Triangulate a polygon (simple, concave included; self intersections are cured as much as possible)
 * @param coords x, y of the vertices
 * @param n number of vertices
 * @param out output, at least 3 * (n - 2) free values from `offset`
 * @param base added to the vertex indices written
 * @returns number of indices written (3 per triangle)
 */
export function earcut(
	coords: ArrayLike<number>,
	n: number,
	out: Uint32Array,
	offset = 0,
	base = 0,
): number {
	const sink: Sink = {
		out,
		base,
		pos: offset,
	};
	const len = n * 2;
	const outer = linkedList(coords, len);
	if (!outer || outer.next === outer.prev) {
		return 0;
	}

	let minX = 0;
	let minY = 0;
	let invSize = 0;
	// big polygon: z-order curve hash to find the points inside the ears faster
	if (n > 80) {
		minX = coords[0] as number;
		minY = coords[1] as number;
		let maxX = minX;
		let maxY = minY;
		for (let i = 2; i < len; i += 2) {
			const x = coords[i] as number;
			const y = coords[i + 1] as number;
			if (x < minX) {
				minX = x;
			}
			if (y < minY) {
				minY = y;
			}
			if (x > maxX) {
				maxX = x;
			}
			if (y > maxY) {
				maxY = y;
			}
		}
		invSize = Math.max(maxX - minX, maxY - minY);
		invSize = invSize !== 0 ? 32767 / invSize : 0;
	}

	earcutLinked(outer, sink, minX, minY, invSize, 0);
	return sink.pos - offset;
}

/** Circular doubly linked list of the vertices, clockwise */
function linkedList(data: ArrayLike<number>, end: number): Node | null {
	let last: Node | null = null;
	if (signedArea(data, end) > 0) {
		for (let i = 0; i < end; i += 2) {
			last = insertNode(i / 2, data[i] as number, data[i + 1] as number, last);
		}
	} else {
		for (let i = end - 2; i >= 0; i -= 2) {
			last = insertNode(i / 2, data[i] as number, data[i + 1] as number, last);
		}
	}
	if (last && equals(last, last.next)) {
		removeNode(last);
		last = last.next;
	}
	return last;
}

/** Remove the collinear or duplicate points */
function filterPoints(start: Node, end?: Node): Node {
	let stop = end ?? start;
	let p = start;
	let again: boolean;
	do {
		again = false;
		if (equals(p, p.next) || area(p.prev, p, p.next) === 0) {
			removeNode(p);
			p = stop = p.prev;
			if (p === p.next) {
				break;
			}
			again = true;
		} else {
			p = p.next;
		}
	} while (again || p !== stop);
	return stop;
}

/** Main ear slicing loop */
function earcutLinked(
	start: Node,
	sink: Sink,
	minX: number,
	minY: number,
	invSize: number,
	pass: number,
): void {
	let ear = start;
	if (pass === 0 && invSize) {
		indexCurve(ear, minX, minY, invSize);
	}
	let stop = ear;

	while (ear.prev !== ear.next) {
		const prev = ear.prev;
		const next = ear.next;
		if (invSize ? isEarHashed(ear, minX, minY, invSize) : isEar(ear)) {
			emit(sink, prev, ear, next);
			removeNode(ear);
			// skipping the next vertex leads to less sliver triangles
			ear = next.next;
			stop = next.next;
			continue;
		}
		ear = next;

		// no more ears in the remaining polygon
		if (ear === stop) {
			if (pass === 0) {
				// filter the points and slice again
				earcutLinked(filterPoints(ear), sink, minX, minY, invSize, 1);
			} else if (pass === 1) {
				// cure the small self intersections
				ear = cureLocalIntersections(filterPoints(ear), sink);
				earcutLinked(ear, sink, minX, minY, invSize, 2);
			} else if (pass === 2) {
				// last resort: split the polygon in two
				splitEarcut(ear, sink, minX, minY, invSize);
			}
			break;
		}
	}
}

/** Bounding box of a triangle */
function inBox(p: Node, x0: number, y0: number, x1: number, y1: number): boolean {
	return p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1;
}

/** Is the node a valid ear (no other point inside the triangle)? */
function isEar(ear: Node): boolean {
	const a = ear.prev;
	const b = ear;
	const c = ear.next;
	if (area(a, b, c) >= 0) {
		// reflex
		return false;
	}
	const ax = a.x;
	const bx = b.x;
	const cx = c.x;
	const ay = a.y;
	const by = b.y;
	const cy = c.y;
	const x0 = Math.min(ax, bx, cx);
	const y0 = Math.min(ay, by, cy);
	const x1 = Math.max(ax, bx, cx);
	const y1 = Math.max(ay, by, cy);

	let p = c.next;
	while (p !== a) {
		if (
			inBox(p, x0, y0, x1, y1) &&
			pointInTriangleExceptFirst(ax, ay, bx, by, cx, cy, p.x, p.y) &&
			area(p.prev, p, p.next) >= 0
		) {
			return false;
		}
		p = p.next;
	}
	return true;
}

/** isEar() with the z-order hash */
function isEarHashed(ear: Node, minX: number, minY: number, invSize: number): boolean {
	const a = ear.prev;
	const b = ear;
	const c = ear.next;
	if (area(a, b, c) >= 0) {
		return false;
	}
	const ax = a.x;
	const bx = b.x;
	const cx = c.x;
	const ay = a.y;
	const by = b.y;
	const cy = c.y;
	const x0 = Math.min(ax, bx, cx);
	const y0 = Math.min(ay, by, cy);
	const x1 = Math.max(ax, bx, cx);
	const y1 = Math.max(ay, by, cy);

	// z-order range of the triangle bbox
	const minZ = zOrder(x0, y0, minX, minY, invSize);
	const maxZ = zOrder(x1, y1, minX, minY, invSize);

	let p = ear.prevZ;
	let n = ear.nextZ;
	// both directions
	while (p && p.z >= minZ && n && n.z <= maxZ) {
		if (p !== a && p !== c && blocksEar(p, ax, ay, bx, by, cx, cy, x0, y0, x1, y1)) {
			return false;
		}
		p = p.prevZ;
		if (n !== a && n !== c && blocksEar(n, ax, ay, bx, by, cx, cy, x0, y0, x1, y1)) {
			return false;
		}
		n = n.nextZ;
	}
	// remaining points in decreasing z-order
	while (p && p.z >= minZ) {
		if (p !== a && p !== c && blocksEar(p, ax, ay, bx, by, cx, cy, x0, y0, x1, y1)) {
			return false;
		}
		p = p.prevZ;
	}
	// remaining points in increasing z-order
	while (n && n.z <= maxZ) {
		if (n !== a && n !== c && blocksEar(n, ax, ay, bx, by, cx, cy, x0, y0, x1, y1)) {
			return false;
		}
		n = n.nextZ;
	}
	return true;
}

/** Is the point p inside the ear triangle (a, b, c), and not reflex? */
function blocksEar(
	p: Node,
	ax: number,
	ay: number,
	bx: number,
	by: number,
	cx: number,
	cy: number,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
): boolean {
	return (
		inBox(p, x0, y0, x1, y1) &&
		pointInTriangleExceptFirst(ax, ay, bx, by, cx, cy, p.x, p.y) &&
		area(p.prev, p, p.next) >= 0
	);
}

/** Cure the small local self intersections */
function cureLocalIntersections(start: Node, sink: Sink): Node {
	let first = start;
	let p = start;
	do {
		const a = p.prev;
		const b = p.next.next;
		if (
			!equals(a, b) &&
			intersects(a, p, p.next, b) &&
			locallyInside(a, b) &&
			locallyInside(b, a)
		) {
			emit(sink, a, p, b);
			// remove the two nodes involved
			removeNode(p);
			removeNode(p.next);
			p = first = b;
		}
		p = p.next;
	} while (p !== first);
	return filterPoints(p);
}

/** Split the polygon in two along a valid diagonal, and triangulate both parts */
function splitEarcut(start: Node, sink: Sink, minX: number, minY: number, invSize: number): void {
	let a = start;
	do {
		let b = a.next.next;
		while (b !== a.prev) {
			if (a.i !== b.i && isValidDiagonal(a, b)) {
				let c = splitPolygon(a, b);
				// filter the collinear points around the cuts
				a = filterPoints(a, a.next);
				c = filterPoints(c, c.next);
				earcutLinked(a, sink, minX, minY, invSize, 0);
				earcutLinked(c, sink, minX, minY, invSize, 0);
				return;
			}
			b = b.next;
		}
		a = a.next;
	} while (a !== start);
}

/** Link the nodes in z-order */
function indexCurve(start: Node, minX: number, minY: number, invSize: number): void {
	let p = start;
	do {
		if (p.z === 0) {
			p.z = zOrder(p.x, p.y, minX, minY, invSize);
		}
		p.prevZ = p.prev;
		p.nextZ = p.next;
		p = p.next;
	} while (p !== start);
	(p.prevZ as Node).nextZ = null;
	p.prevZ = null;
	sortLinked(p);
}

/** Linked list merge sort on z (Simon Tatham) */
function sortLinked(start: Node): void {
	let list: Node | null = start;
	let inSize = 1;
	let numMerges: number;
	do {
		let p: Node | null = list;
		list = null;
		let tail: Node | null = null;
		numMerges = 0;
		while (p) {
			numMerges++;
			let q: Node | null = p;
			let pSize = 0;
			for (let i = 0; i < inSize; i++) {
				pSize++;
				q = q.nextZ;
				if (!q) {
					break;
				}
			}
			let qSize = inSize;
			while (pSize > 0 || (qSize > 0 && q)) {
				let e: Node;
				if (pSize !== 0 && (qSize === 0 || !q || (p as Node).z <= q.z)) {
					e = p as Node;
					p = e.nextZ;
					pSize--;
				} else {
					e = q as Node;
					q = e.nextZ;
					qSize--;
				}
				if (tail) {
					tail.nextZ = e;
				} else {
					list = e;
				}
				e.prevZ = tail;
				tail = e;
			}
			p = q;
		}
		if (tail) {
			tail.nextZ = null;
		}
		inSize *= 2;
	} while (numMerges > 1);
}

/** z-order of a point (coordinates mapped to 15 bits integers) */
function zOrder(px: number, py: number, minX: number, minY: number, invSize: number): number {
	let x = ((px - minX) * invSize) | 0;
	let y = ((py - minY) * invSize) | 0;
	x = (x | (x << 8)) & 0x00ff00ff;
	x = (x | (x << 4)) & 0x0f0f0f0f;
	x = (x | (x << 2)) & 0x33333333;
	x = (x | (x << 1)) & 0x55555555;
	y = (y | (y << 8)) & 0x00ff00ff;
	y = (y | (y << 4)) & 0x0f0f0f0f;
	y = (y | (y << 2)) & 0x33333333;
	y = (y | (y << 1)) & 0x55555555;
	return x | (y << 1);
}

function pointInTriangle(
	ax: number,
	ay: number,
	bx: number,
	by: number,
	cx: number,
	cy: number,
	px: number,
	py: number,
): boolean {
	return (
		(cx - px) * (ay - py) >= (ax - px) * (cy - py) &&
		(ax - px) * (by - py) >= (bx - px) * (ay - py) &&
		(bx - px) * (cy - py) >= (cx - px) * (by - py)
	);
}

/** pointInTriangle(), false for the first vertex of the triangle */
function pointInTriangleExceptFirst(
	ax: number,
	ay: number,
	bx: number,
	by: number,
	cx: number,
	cy: number,
	px: number,
	py: number,
): boolean {
	return !(ax === px && ay === py) && pointInTriangle(ax, ay, bx, by, cx, cy, px, py);
}

/** Is the diagonal between two nodes inside the polygon? */
function isValidDiagonal(a: Node, b: Node): boolean {
	return (
		a.next.i !== b.i &&
		a.prev.i !== b.i &&
		!intersectsPolygon(a, b) &&
		((locallyInside(a, b) &&
			locallyInside(b, a) &&
			middleInside(a, b) &&
			// no opposite-facing sectors
			(area(a.prev, a, b.prev) !== 0 || area(a, b.prev, b) !== 0)) ||
			// zero length diagonal
			(equals(a, b) && area(a.prev, a, a.next) > 0 && area(b.prev, b, b.next) > 0))
	);
}

/** Signed area of a triangle */
function area(p: Node, q: Node, r: Node): number {
	return (q.y - p.y) * (r.x - q.x) - (q.x - p.x) * (r.y - q.y);
}

function equals(a: Node, b: Node): boolean {
	return a.x === b.x && a.y === b.y;
}

function sign(v: number): number {
	return v > 0 ? 1 : v < 0 ? -1 : 0;
}

/** For collinear points, is q on the segment pr? */
function onSegment(p: Node, q: Node, r: Node): boolean {
	return (
		q.x <= Math.max(p.x, r.x) &&
		q.x >= Math.min(p.x, r.x) &&
		q.y <= Math.max(p.y, r.y) &&
		q.y >= Math.min(p.y, r.y)
	);
}

/** Do the segments p1q1 and p2q2 intersect? */
function intersects(p1: Node, q1: Node, p2: Node, q2: Node): boolean {
	const o1 = sign(area(p1, q1, p2));
	const o2 = sign(area(p1, q1, q2));
	const o3 = sign(area(p2, q2, p1));
	const o4 = sign(area(p2, q2, q1));
	return (
		(o1 !== o2 && o3 !== o4) ||
		(o1 === 0 && onSegment(p1, p2, q1)) ||
		(o2 === 0 && onSegment(p1, q2, q1)) ||
		(o3 === 0 && onSegment(p2, p1, q2)) ||
		(o4 === 0 && onSegment(p2, q1, q2))
	);
}

/** Does the diagonal ab intersect an edge of the polygon? */
function intersectsPolygon(a: Node, b: Node): boolean {
	let p = a;
	do {
		if (
			p.i !== a.i &&
			p.next.i !== a.i &&
			p.i !== b.i &&
			p.next.i !== b.i &&
			intersects(p, p.next, a, b)
		) {
			return true;
		}
		p = p.next;
	} while (p !== a);
	return false;
}

/** Is the diagonal ab locally inside the polygon? */
function locallyInside(a: Node, b: Node): boolean {
	return area(a.prev, a, a.next) < 0
		? area(a, b, a.next) >= 0 && area(a, a.prev, b) >= 0
		: area(a, b, a.prev) < 0 || area(a, a.next, b) < 0;
}

/** Is the middle of the diagonal ab inside the polygon? */
function middleInside(a: Node, b: Node): boolean {
	let p = a;
	let inside = false;
	const px = (a.x + b.x) / 2;
	const py = (a.y + b.y) / 2;
	do {
		if (
			p.y > py !== p.next.y > py &&
			p.next.y !== p.y &&
			px < ((p.next.x - p.x) * (py - p.y)) / (p.next.y - p.y) + p.x
		) {
			inside = !inside;
		}
		p = p.next;
	} while (p !== a);
	return inside;
}

/** Split the polygon in two by the diagonal ab (the nodes a and b are duplicated) */
function splitPolygon(a: Node, b: Node): Node {
	const a2 = createNode(a.i, a.x, a.y);
	const b2 = createNode(b.i, b.x, b.y);
	const an = a.next;
	const bp = b.prev;
	a.next = b;
	b.prev = a;
	a2.next = an;
	an.prev = a2;
	b2.next = a2;
	a2.prev = b2;
	bp.next = b2;
	b2.prev = bp;
	return b2;
}

function createNode(i: number, x: number, y: number): Node {
	const node = {
		i,
		x,
		y,
		z: 0,
		prevZ: null,
		nextZ: null,
	} as unknown as Node;
	node.prev = node;
	node.next = node;
	return node;
}

/** Create a node, linked after the previous one */
function insertNode(i: number, x: number, y: number, last: Node | null): Node {
	const p = createNode(i, x, y);
	if (last) {
		p.next = last.next;
		p.prev = last;
		last.next.prev = p;
		last.next = p;
	}
	return p;
}

function removeNode(p: Node): void {
	p.next.prev = p.prev;
	p.prev.next = p.next;
	if (p.prevZ) {
		p.prevZ.nextZ = p.nextZ;
	}
	if (p.nextZ) {
		p.nextZ.prevZ = p.prevZ;
	}
}

function signedArea(data: ArrayLike<number>, end: number): number {
	let sum = 0;
	for (let i = 0, j = end - 2; i < end; i += 2) {
		sum +=
			((data[j] as number) - (data[i] as number)) *
			((data[i + 1] as number) + (data[j + 1] as number));
		j = i;
	}
	return sum;
}
