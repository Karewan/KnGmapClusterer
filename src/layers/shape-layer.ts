/**
 * KnShapeLayer: circles and polygons drawn with WebGL2.
 *
 * Built for big volumes without freezing the page:
 * - the main thread only copies the coordinates in flat arrays, the projection and the
 *   triangulation run in the shared worker (above 20k vertices) or in slices of 8 ms,
 * - 3 draw calls whatever the number of shapes (fills, circles, outlines) + 1 for the labels,
 *   geometry never rebuilt when panning or zooming (world coordinates, sizes in px in the shaders),
 * - colors in a style texture: hover, hidden shapes and color changes update a few texels,
 * - labels rasterized only for the visible shapes large enough to hold them, 4 ms per frame,
 * - geometry cached by shape object: a reload only builds the new shapes.
 */

import { latY, lngX, xLng, yLat } from "../core/mercator.ts";
import { poleOfInaccessibility } from "../core/polygon.ts";
import { haversine } from "../core/route-stats.ts";
import {
	KIND_CIRCLE,
	type PackedShapes,
	packShapeInput,
	runSliced,
	ShapeAssembler,
	ShapeBuilder,
} from "../core/shape-pack.ts";
import type { KnShape } from "../core/shapes.ts";
import { whenMapReadyForViewport } from "../maps/ready.ts";
import { parseColor, WHITE } from "../render/color.ts";
import { InstanceBuffer } from "../render/gl/instances.ts";
import { SPRITE } from "../render/gl/layouts.ts";
import type { Renderer } from "../render/gl/renderer.ts";
import { STYLE_FILL, STYLE_STROKE, StyleTexture } from "../render/gl/styles.ts";
import { getText, type KnFont, type ResolvedFont, resolveFont } from "../render/icons.ts";
import {
	type KnInfoContent,
	KnInfoWindow,
	type KnInfoWindowOptions,
} from "../render/info-window.ts";
import { KnOverlay, type KnPointer, type OverlayLayer } from "../render/overlay.ts";
import type { KnView } from "../render/view.ts";
import { pushSprite } from "../render/write.ts";
import type { KnEventBase, KnPoint } from "../types.ts";
import { runInWorker } from "../worker/client.ts";
import type { WorkerResult, WorkerTask } from "../worker/protocol.ts";

/** An item of the layer: a shape and your own properties */
export interface KnShapeItem {
	readonly shape: KnShape;
}

export interface KnShapeEvent<T> extends KnEventBase {
	readonly type: "shape";
	readonly item: T;
	/** index of the item in the loaded array */
	readonly index: number;
}

export interface KnShapeLabelOptions<T> {
	/** text of the label (default: the `label` property of the item), null to hide it */
	readonly text?: (item: T) => string | number | null | undefined;
	/** text font (default white bold 12 px) */
	readonly font?: KnFont;
	/** background color (default: shape color) */
	readonly background?: string;
}

export interface KnShapeOptions<T extends KnShapeItem> {
	/** color of the shapes: border, fill and label (default #1a73e8) */
	readonly color?: string | ((item: T, index: number) => string);
	/** opacity of the fill (default 0.15) */
	readonly fillOpacity?: number;
	/** opacity of the fill of the shape under the pointer (default fillOpacity + 0.15) */
	readonly hoverFillOpacity?: number;
	/** border width in CSS px, 0 for none (default 2) */
	readonly strokeWidth?: number;
	/** labels at the pole of inaccessibility (center of the circles), false to hide them */
	readonly labels?: KnShapeLabelOptions<T> | false;
	/** fit the map to the shapes on load (default true) */
	readonly fit?: boolean;
	/** build the shapes in a Web Worker: 'auto' (default) above 20k polygon vertices */
	readonly worker?: "auto" | boolean;
	/** drawing order (default -6: below the zones and the clusterers, above the routes) */
	readonly zIndex?: number;
	/**
	 * click on a shape (the smallest one when shapes are nested). Without onClick, onHover,
	 * infoWindow and hoverFillOpacity, the layer ignores the pointer
	 */
	readonly onClick?: (e: KnShapeEvent<T>) => void;
	/** pointer entering (event) or leaving (null) a shape */
	readonly onHover?: (e: KnShapeEvent<T> | null) => void;
	/** content of the info window opened at the clicked position (null: no info window) */
	readonly infoWindow?: (e: KnShapeEvent<T>) => KnInfoContent;
	readonly infoWindowOptions?: KnInfoWindowOptions;
}

const DEFAULT_COLOR = "#1a73e8";
const WORKER_THRESHOLD = 20_000;
/** time budget of the labels rasterization per frame (ms) */
const LABEL_BUDGET = 4;
/** duration of a slice of work on the main thread (ms) */
const SLICE = 8;

const LABEL_FONT: ResolvedFont = {
	color: "#fff",
	size: 12,
	family: "Roboto, Arial, sans-serif",
	weight: "bold",
	halo: null,
	haloWidth: 0,
};

/** Shape already built: index in a pack (weak: the old packs can be collected) */
interface CacheEntry {
	readonly pack: WeakRef<PackedShapes>;
	readonly index: number;
}

function clamp01(v: number): number {
	return Math.max(0, Math.min(1, v));
}

function withAlpha(color: number, alpha: number): number {
	return ((color & 0x00ffffff) | (Math.round(clamp01(alpha) * 255) << 24)) >>> 0;
}

/**
 * Circles and polygons drawn with WebGL2.
 *
 * @example
 * const shapes = new KnShapeLayer(map, { onClick: (e) => console.log(e.item) });
 * shapes.load([
 *   { shape: { kind: "circle", x: 2.35, y: 48.85, radius: 500 }, label: "Louvre" },
 *   { shape: { kind: "polygon", ring: [{ x: 2.3, y: 48.8 }, { x: 2.4, y: 48.8 }, { x: 2.35, y: 48.9 }] } },
 * ]);
 */
export class KnShapeLayer<T extends KnShapeItem = KnShapeItem> {
	readonly map: google.maps.Map;
	private opts: KnShapeOptions<T>;
	private readonly overlay: KnOverlay;
	private readonly layer: OverlayLayer;
	private readonly info: KnInfoWindow;
	private infoOpen = false;
	private loadToken = 0;

	// data
	private items: readonly T[] = [];
	private pack: PackedShapes | null = null;
	private indexOf = new Map<T, number>();
	private readonly cache = new WeakMap<KnShape, CacheEntry>();
	/** base color of each shape */
	private colors = new Uint32Array(0);
	private hidden = new Uint8Array(0);
	private readonly hiddenItems = new WeakSet<T>();
	private hovered = -1;

	// render state
	private readonly styles = new StyleTexture();
	private readonly labels = new InstanceBuffer(SPRITE);
	private labelsDirty = true;
	private labelsPending = false;
	private labelZoom = Number.NaN;
	private labelBox:
		| [
				number,
				number,
				number,
				number,
		  ]
		| null = null;
	private atlasGen = -1;
	private renderer: Renderer | null = null;

	constructor(map: google.maps.Map, options: KnShapeOptions<T> = {}) {
		this.map = map;
		this.opts = options;
		this.overlay = KnOverlay.for(map);
		this.info = KnInfoWindow.for(map);
		const self = this;
		this.layer = {
			get zIndex(): number {
				return self.opts.zIndex ?? -6;
			},
			render: (r, view) => this.render(r, view),
			hitTest: (view, x, y) => this.hitTest(view, x, y),
			click: (hit, e) => this.onClick(hit, e),
			hover: (hit, e) => this.onHover(hit, e),
			invalidate: () => {
				this.labelsDirty = true;
			},
			destroy: () => this.destroy(),
		};
		this.overlay.add(this.layer);
	}

	/** Current options */
	get options(): KnShapeOptions<T> {
		return this.opts;
	}

	/**
	 * Load the shapes (replaces the previous ones). Shapes are immutable: to change one, replace its
	 * `shape` object (the unchanged shape objects are not rebuilt)
	 * @returns resolved once the shapes are drawn
	 */
	async load(
		items: readonly T[],
		options: {
			readonly fit?: boolean;
		} = {},
	): Promise<void> {
		const token = ++this.loadToken;
		const n = items.length;

		// 1. shapes already built (cache), and the new ones
		const sources: (PackedShapes | null)[] = new Array(n).fill(null);
		const indices = new Int32Array(n);
		const todo: number[] = [];
		const todoShapes: KnShape[] = [];
		let vertices = 0;
		let minX = Number.POSITIVE_INFINITY;
		let minY = Number.POSITIVE_INFINITY;
		let maxX = Number.NEGATIVE_INFINITY;
		let maxY = Number.NEGATIVE_INFINITY;
		for (let k = 0; k < n; k++) {
			const shape = (items[k] as T).shape;
			const entry = this.cache.get(shape);
			const pack = entry?.pack.deref();
			if (entry && pack) {
				sources[k] = pack;
				indices[k] = entry.index;
				const b = pack.bounds;
				const o = 4 * entry.index;
				minX = Math.min(minX, b[o] as number);
				minY = Math.min(minY, b[o + 1] as number);
				maxX = Math.max(maxX, b[o + 2] as number);
				maxY = Math.max(maxY, b[o + 3] as number);
			} else {
				todo.push(k);
				todoShapes.push(shape);
				if (shape.kind === "polygon") {
					vertices += shape.ring.length;
				}
			}
		}

		// 2. build the new shapes: in the worker, else in slices on the main thread
		let built: PackedShapes | null = null;
		if (todo.length > 0) {
			const pending = runInWorker(
				() => {
					const input = packShapeInput(todoShapes);
					minX = Math.min(minX, input.minX);
					minY = Math.min(minY, input.minY);
					maxX = Math.max(maxX, input.maxX);
					maxY = Math.max(maxY, input.maxY);
					return {
						type: "shapes",
						input: input.input,
					};
				},
				(this.opts.worker ?? "auto") === "auto"
					? vertices > WORKER_THRESHOLD
					: this.opts.worker === true,
				(task) => this.buildLocally(task, token),
			);
			// the input is packed synchronously: the map moves while the shapes are built
			if (options.fit ?? this.opts.fit ?? true) {
				this.fitWorld(minX, minY, maxX, maxY);
			}
			const result = await pending.catch((e: unknown) => {
				if (e instanceof CancelledError) {
					return null;
				}
				throw e;
			});
			if (token !== this.loadToken || result?.type !== "shapes") {
				return;
			}
			built = result.shapes;
			todo.forEach((k, j) => {
				sources[k] = built;
				indices[k] = j;
			});
		} else if (options.fit ?? this.opts.fit ?? true) {
			this.fitWorld(minX, minY, maxX, maxY);
		}

		// 3. a single pack in the right order (first load, unchanged reload): used as is
		let pack: PackedShapes | null = sources[0] ?? null;
		for (let k = 0; k < n && pack; k++) {
			if (sources[k] !== pack || indices[k] !== k) {
				pack = null;
			}
		}
		if (!pack || pack.count !== n) {
			const assembler = new ShapeAssembler(sources as PackedShapes[], indices);
			if (!(await runSliced(assembler, SLICE, () => token !== this.loadToken))) {
				return;
			}
			if (token !== this.loadToken) {
				return;
			}
			pack = assembler.result();
		}
		this.commit(items, pack);
	}

	/** Update some options (no rebuild of the geometry) */
	setOptions(options: Partial<KnShapeOptions<T>>): void {
		this.opts = {
			...this.opts,
			...options,
		};
		if ("zIndex" in options) {
			this.overlay.sort();
		}
		if (!this.interactive && this.hovered >= 0) {
			this.hovered = -1;
		}
		if ("color" in options || "fillOpacity" in options || "hoverFillOpacity" in options) {
			this.updateStyles();
		} else if (this.hovered >= 0) {
			this.writeStyle(this.hovered);
		}
		this.labelsDirty = true;
		this.overlay.requestRender();
	}

	/** Loaded items */
	getItems(): readonly T[] {
		return this.items;
	}

	/**
	 * Items whose shape contains a position (hidden ones included), the smallest first
	 * @param point x = longitude, y = latitude
	 */
	getAt(point: KnPoint): T[] {
		const x = lngX(point.x);
		const y = latY(point.y);
		const found: number[] = [];
		for (let k = 0; k < this.items.length; k++) {
			if (this.contains(k, x, y, point.x, point.y)) {
				found.push(k);
			}
		}
		const areas = (this.pack as PackedShapes | null)?.areas;
		if (areas) {
			found.sort((a, b) => (areas[a] as number) - (areas[b] as number));
		}
		return found.map((k) => this.items[k] as T);
	}

	/**
	 * Hide a shape (ex: while a google.maps.Polygon / Circle edits it), or show it again.
	 * Kept by item across the reloads.
	 */
	setHidden(item: T, hidden: boolean): void {
		if (hidden) {
			this.hiddenItems.add(item);
		} else {
			this.hiddenItems.delete(item);
		}
		const k = this.indexOf.get(item);
		if (k === undefined || this.hidden[k] === (hidden ? 1 : 0)) {
			return;
		}
		this.hidden[k] = hidden ? 1 : 0;
		this.writeStyle(k);
		this.labelsDirty = true;
		this.overlay.requestRender();
	}

	/** Fit the map to the shapes */
	fitBounds(items: readonly T[] = this.items, padding: number | google.maps.Padding = 40): void {
		const pack = this.pack;
		let minX = Number.POSITIVE_INFINITY;
		let minY = Number.POSITIVE_INFINITY;
		let maxX = Number.NEGATIVE_INFINITY;
		let maxY = Number.NEGATIVE_INFINITY;
		for (const item of items) {
			const k = this.indexOf.get(item);
			if (pack && k !== undefined) {
				const o = 4 * k;
				minX = Math.min(minX, pack.bounds[o] as number);
				minY = Math.min(minY, pack.bounds[o + 1] as number);
				maxX = Math.max(maxX, pack.bounds[o + 2] as number);
				maxY = Math.max(maxY, pack.bounds[o + 3] as number);
			}
		}
		this.fitWorld(minX, minY, maxX, maxY, padding);
	}

	/** Remove the shapes */
	clear(): void {
		this.loadToken++;
		this.commit([], null);
	}

	/** Remove the layer from the map */
	destroy(): void {
		this.clear();
		if (this.infoOpen) {
			this.info.close();
		}
		this.overlay.remove(this.layer);
		if (this.renderer) {
			this.renderer.release(this.labels);
			this.renderer.releaseStyles(this.styles);
		}
	}

	// ---------------------------------------------------------------------------------------------
	// Data
	// ---------------------------------------------------------------------------------------------

	/** Build on the main thread, in slices (no worker) */
	private async buildLocally(task: WorkerTask, token: number): Promise<WorkerResult> {
		if (task.type !== "shapes") {
			throw new Error("KnGmapClusterer: unexpected task");
		}
		const builder = new ShapeBuilder(task.input);
		if (!(await runSliced(builder, SLICE, () => token !== this.loadToken))) {
			throw new CancelledError();
		}
		return {
			type: "shapes",
			shapes: builder.result(),
		};
	}

	private commit(items: readonly T[], pack: PackedShapes | null): void {
		const old = this.pack;
		if (old && old !== pack) {
			this.renderer?.releaseShapes(old);
		}
		const n = items.length;
		this.items = items;
		this.pack = pack;
		this.indexOf = new Map();
		this.hidden = new Uint8Array(n);
		if (pack) {
			const ref = new WeakRef(pack);
			for (let k = 0; k < n; k++) {
				const item = items[k] as T;
				this.indexOf.set(item, k);
				this.cache.set(item.shape, {
					pack: ref,
					index: k,
				});
				if (this.hiddenItems.has(item)) {
					this.hidden[k] = 1;
				}
			}
		}
		this.hovered = -1;
		this.updateStyles();
		this.labelsDirty = true;
		this.overlay.requestRender();
	}

	private get interactive(): boolean {
		const o = this.opts;
		return (
			o.onClick !== undefined ||
			o.onHover !== undefined ||
			o.infoWindow !== undefined ||
			o.hoverFillOpacity !== undefined
		);
	}

	/** Colors of every shape */
	private updateStyles(): void {
		const n = this.items.length;
		const color = this.opts.color ?? DEFAULT_COLOR;
		this.colors = new Uint32Array(n);
		if (typeof color === "function") {
			for (let k = 0; k < n; k++) {
				this.colors[k] = parseColor(color(this.items[k] as T, k));
			}
		} else {
			this.colors.fill(parseColor(color));
		}
		this.styles.reset(n);
		for (let k = 0; k < n; k++) {
			this.writeStyle(k);
		}
		this.labelsDirty = true;
	}

	/** Colors of a shape in the style texture */
	private writeStyle(k: number): void {
		const c = this.colors[k] as number;
		if (this.hidden[k]) {
			this.styles.set(k, STYLE_FILL, 0);
			this.styles.set(k, STYLE_STROKE, 0);
			return;
		}
		const fill = this.opts.fillOpacity ?? 0.15;
		const opacity =
			k === this.hovered ? (this.opts.hoverFillOpacity ?? Math.min(1, fill + 0.15)) : fill;
		this.styles.set(k, STYLE_FILL, opacity > 0 ? withAlpha(c, opacity) : 0);
		this.styles.set(k, STYLE_STROKE, c);
	}

	/** Is a world position inside the shape k? */
	private contains(k: number, x: number, y: number, lng: number, lat: number): boolean {
		const p = this.pack;
		if (!p) {
			return false;
		}
		const b = p.bounds;
		const o = 4 * k;
		const minX = b[o] as number;
		const maxX = b[o + 2] as number;
		// world copies: bring x near the shape
		const zx = x - Math.round(x - (minX + maxX) / 2);
		if (zx < minX || zx > maxX || y < (b[o + 1] as number) || y > (b[o + 3] as number)) {
			return false;
		}
		if (p.kinds[k] === KIND_CIRCLE) {
			const g = p.geo;
			return (
				haversine(g[3 * k] as number, g[3 * k + 1] as number, lng, lat) <=
				(g[3 * k + 2] as number)
			);
		}
		// ray casting on the packed vertices (closed ring: the last vertex is the first one)
		const pos = p.pos;
		const s = p.vStart[k] as number;
		const count = p.vCount[k] as number;
		let inside = false;
		let ax = (pos[4 * s] as number) + (pos[4 * s + 2] as number);
		let ay = (pos[4 * s + 1] as number) + (pos[4 * s + 3] as number);
		for (let i = 1; i < count; i++) {
			const q = 4 * (s + i);
			const bx = (pos[q] as number) + (pos[q + 2] as number);
			const by = (pos[q + 1] as number) + (pos[q + 3] as number);
			if (ay > y !== by > y && zx < ((bx - ax) * (y - ay)) / (by - ay) + ax) {
				inside = !inside;
			}
			ax = bx;
			ay = by;
		}
		return inside;
	}

	/** Change the viewport to a world bbox */
	private fitWorld(
		minX: number,
		minY: number,
		maxX: number,
		maxY: number,
		padding: number | google.maps.Padding = 40,
	): void {
		if (!(minX <= maxX && minY <= maxY)) {
			return;
		}
		whenMapReadyForViewport(this.map, () =>
			this.map.fitBounds(
				{
					west: xLng(minX),
					south: yLat(maxY),
					east: xLng(maxX),
					north: yLat(minY),
				},
				padding,
			),
		);
	}

	// ---------------------------------------------------------------------------------------------
	// Render
	// ---------------------------------------------------------------------------------------------

	private render(r: Renderer, view: KnView): boolean {
		this.renderer = r;
		const pack = this.pack;
		if (!pack || pack.count === 0) {
			return false;
		}
		r.drawShapes(pack, this.styles, Math.max(0, this.opts.strokeWidth ?? 2));

		if (this.opts.labels === false) {
			return false;
		}
		const box = this.labelBox;
		const inside =
			box !== null &&
			view.minX >= box[0] &&
			view.minY >= box[1] &&
			view.maxX <= box[2] &&
			view.maxY <= box[3];
		if (
			this.labelsDirty ||
			this.labelsPending ||
			r.atlas.generation !== this.atlasGen ||
			view.zoom !== this.labelZoom ||
			!inside
		) {
			const gen = r.atlas.generation;
			this.labelsPending = this.rebuildLabels(r, view);
			if (r.atlas.generation !== gen) {
				// the atlas was reset while rasterizing: the previous entries are gone
				this.labelsPending = this.rebuildLabels(r, view);
			}
		}
		r.drawSprites(this.labels);
		return this.labelsPending;
	}

	/**
	 * Labels of the visible shapes large enough to hold them
	 * @returns true if the time budget was exceeded (to be continued on the next frame)
	 */
	private rebuildLabels(r: Renderer, view: KnView): boolean {
		this.labels.clear();
		this.labelsDirty = false;
		this.atlasGen = r.atlas.generation;
		this.labelZoom = view.zoom;
		const pw = (view.maxX - view.minX) * 0.5;
		const ph = (view.maxY - view.minY) * 0.5;
		const box: [
			number,
			number,
			number,
			number,
		] = [
			view.minX - pw,
			view.minY - ph,
			view.maxX + pw,
			view.maxY + ph,
		];
		this.labelBox = box;

		const o = this.opts.labels ?? {};
		const pack = this.pack;
		if (o === false || !pack) {
			return false;
		}
		const textOf =
			o.text ??
			((item: T) =>
				(
					item as {
						label?: string | number | null;
					}
				).label);
		const font = resolveFont(o.font, LABEL_FONT);
		const height = Math.round(font.size * 1.9);
		const padX = Math.round(height * 0.45);
		const scale = view.scale;
		const cx = (box[0] + box[2]) / 2;
		const b = pack.bounds;
		const start = performance.now();

		for (let k = 0; k < pack.count; k++) {
			if (this.hidden[k]) {
				continue;
			}
			const minX = b[4 * k] as number;
			const minY = b[4 * k + 1] as number;
			const maxX = b[4 * k + 2] as number;
			const maxY = b[4 * k + 3] as number;
			const shift = Math.round(cx - (minX + maxX) / 2);
			if (
				maxX + shift < box[0] ||
				minX + shift > box[2] ||
				maxY < box[1] ||
				minY > box[3] ||
				(maxY - minY) * scale < height
			) {
				continue;
			}
			const raw = textOf(this.items[k] as T);
			if (raw === null || raw === undefined || raw === "") {
				continue;
			}
			const text = String(raw);
			// estimated width (the exact one needs the rasterization)
			if ((maxX - minX) * scale < text.length * font.size * 0.6 + 2 * padX) {
				continue;
			}
			if (performance.now() - start > LABEL_BUDGET) {
				return true;
			}
			const [lx, ly] = this.labelPosition(pack, k);
			const css = this.opts.color;
			const bg =
				o.background ??
				(typeof css === "function" ? css(this.items[k] as T, k) : (css ?? DEFAULT_COLOR));
			const e = getText(r.atlas, text, font, bg, {
				padX,
				height,
			});
			pushSprite(this.labels, lx, ly, e, 0, 0, WHITE, 0, null, e.height / 2);
		}
		return false;
	}

	/** Pole of inaccessibility of a shape (computed once, kept in the pack) */
	private labelPosition(
		pack: PackedShapes,
		k: number,
	): [
		number,
		number,
	] {
		const poles = pack.poles;
		if (Number.isNaN(poles[2 * k] as number)) {
			const s = pack.vStart[k] as number;
			// ring without its closing vertex
			const n = Math.max(0, (pack.vCount[k] as number) - 1);
			const xs = new Float64Array(n);
			const ys = new Float64Array(n);
			const ring = new Uint32Array(n);
			for (let i = 0; i < n; i++) {
				const q = 4 * (s + i);
				xs[i] = (pack.pos[q] as number) + (pack.pos[q + 2] as number);
				ys[i] = (pack.pos[q + 1] as number) + (pack.pos[q + 3] as number);
				ring[i] = i;
			}
			const [x, y] = poleOfInaccessibility(xs, ys, ring, n > 500 ? 0.02 : 0.005);
			poles[2 * k] = x;
			poles[2 * k + 1] = y;
		}
		return [
			poles[2 * k] as number,
			poles[2 * k + 1] as number,
		];
	}

	// ---------------------------------------------------------------------------------------------
	// Events
	// ---------------------------------------------------------------------------------------------

	/** Smallest visible shape under the pointer, -1 if none */
	private hitTest(_view: KnView, x: number, y: number): number {
		const pack = this.pack;
		if (!pack || !this.interactive) {
			return -1;
		}
		const lng = xLng(x);
		const lat = yLat(y);
		let best = -1;
		let bestArea = Number.POSITIVE_INFINITY;
		for (let k = 0; k < pack.count; k++) {
			const area = pack.areas[k] as number;
			if (!this.hidden[k] && area < bestArea && this.contains(k, x, y, lng, lat)) {
				best = k;
				bestArea = area;
			}
		}
		return best;
	}

	private event(k: number, e: KnPointer | null): KnShapeEvent<T> | null {
		const item = this.items[k];
		if (item === undefined) {
			return null;
		}
		return {
			type: "shape",
			item,
			index: k,
			latLng: e?.latLng ?? null,
			domEvent: e?.domEvent ?? null,
		};
	}

	private onClick(k: number, e: KnPointer): void {
		const ev = this.event(k, e);
		if (!ev) {
			return;
		}
		this.opts.onClick?.(ev);
		const content = this.opts.infoWindow?.(ev);
		if (content) {
			this.infoOpen = true;
			this.info.open(
				content,
				{
					x: xLng(e.x),
					y: yLat(e.y),
				},
				{
					...this.opts.infoWindowOptions,
					onClose: () => {
						this.infoOpen = false;
					},
				},
			);
		}
	}

	private onHover(k: number, e: KnPointer | null): void {
		const prev = this.hovered;
		this.hovered = k;
		if (prev !== k) {
			if (prev >= 0 && prev < this.items.length) {
				this.writeStyle(prev);
			}
			if (k >= 0) {
				this.writeStyle(k);
			}
			this.overlay.requestRender();
		}
		this.opts.onHover?.(k >= 0 ? this.event(k, e) : null);
	}
}

/** A load was replaced by a more recent one */
class CancelledError extends Error {
	constructor() {
		super("cancelled");
		this.name = "CancelledError";
	}
}
