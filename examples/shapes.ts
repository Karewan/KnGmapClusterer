import {
	type KnShape,
	type KnShapeItem,
	KnShapeLayer,
	ringArea,
	ringSelfIntersects,
} from "../src/index.ts";
import { KnOverlay } from "../src/render/overlay.ts";
import { info, prng, setupMap } from "./shared.ts";

type Category = "region" | "district" | "place";

interface Area extends KnShapeItem {
	readonly id: number;
	readonly label: string;
	readonly category: Category;
}

const COLORS: Record<Category, string> = {
	region: "#9334e6",
	district: "#1a73e8",
	place: "#e8710a",
};

const ring = (
	...coords: number[]
): {
	x: number;
	y: number;
}[] => {
	const out: {
		x: number;
		y: number;
	}[] = [];
	for (let i = 0; i < coords.length; i += 2) {
		out.push({
			x: coords[i] as number,
			y: coords[i + 1] as number,
		});
	}
	return out;
};

/**
 * Rectangle of width x height meters centered on (x, y), rotated by `angle` degrees
 * (counterclockwise): a polygon of 4 vertices
 */
function rect(
	x: number,
	y: number,
	width: number,
	height: number,
	angle = 0,
): {
	x: number;
	y: number;
}[] {
	const a = (angle * Math.PI) / 180;
	const cos = Math.cos(a);
	const sin = Math.sin(a);
	// degrees per meter
	const mLat = 1 / 111_195;
	const mLng = mLat / Math.cos((y * Math.PI) / 180);
	return [
		[
			-1,
			-1,
		],
		[
			1,
			-1,
		],
		[
			1,
			1,
		],
		[
			-1,
			1,
		],
	].map(([u, v]) => {
		const dx = ((u as number) * width) / 2;
		const dy = ((v as number) * height) / 2;
		return {
			x: x + (dx * cos - dy * sin) * mLng,
			y: y + (dx * sin + dy * cos) * mLat,
		};
	});
}

/** A few nested shapes */
function demo(): Area[] {
	const list: Omit<Area, "id">[] = [
		{
			label: "Île-de-France",
			category: "region",
			shape: {
				kind: "polygon",
				ring: ring(
					1.6,
					48.4,
					2.3,
					48.15,
					3.1,
					48.3,
					3.5,
					48.75,
					3.3,
					49.15,
					2.5,
					49.25,
					1.75,
					49.1,
				),
			},
		},
		{
			label: "Rungis",
			category: "district",
			shape: {
				kind: "polygon",
				ring: ring(2.33, 48.74, 2.37, 48.735, 2.385, 48.755, 2.36, 48.77, 2.335, 48.762),
			},
		},
		{
			label: "Marché de Rungis",
			category: "place",
			shape: {
				kind: "circle",
				x: 2.358,
				y: 48.752,
				radius: 600,
			},
		},
		{
			label: "Bastille",
			category: "place",
			shape: {
				kind: "circle",
				x: 2.369,
				y: 48.853,
				radius: 250,
			},
		},
		{
			label: "La Défense",
			category: "place",
			shape: {
				kind: "circle",
				x: 2.238,
				y: 48.892,
				radius: 700,
			},
		},
		{
			// concave (L shape)
			label: "Port de Lyon",
			category: "district",
			shape: {
				kind: "polygon",
				ring: ring(
					4.81,
					45.71,
					4.85,
					45.71,
					4.85,
					45.72,
					4.825,
					45.72,
					4.825,
					45.745,
					4.81,
					45.745,
				),
			},
		},
		{
			label: "Confluence",
			category: "place",
			shape: {
				kind: "circle",
				x: 4.817,
				y: 45.735,
				radius: 400,
			},
		},
		{
			label: "Marseille centre",
			category: "region",
			shape: {
				kind: "circle",
				x: 5.37,
				y: 43.3,
				radius: 5000,
			},
		},
		{
			label: "Vieux-Port",
			category: "place",
			shape: {
				kind: "circle",
				x: 5.369,
				y: 43.295,
				radius: 300,
			},
		},
		{
			// concave (star)
			label: "Bordeaux Lac",
			category: "district",
			shape: {
				kind: "polygon",
				ring: Array.from(
					{
						length: 14,
					},
					(_, i) => {
						const a = (Math.PI * i) / 7;
						const r = i % 2 === 0 ? 0.03 : 0.014;
						return {
							x: -0.56 + r * Math.cos(a),
							y: 44.88 + r * Math.sin(a) * 0.7,
						};
					},
				),
			},
		},
		{
			// rectangle
			label: "Jardin du Luxembourg",
			category: "district",
			shape: {
				kind: "polygon",
				ring: rect(2.3372, 48.8462, 520, 450),
			},
		},
		{
			// square
			label: "Place des Vosges",
			category: "place",
			shape: {
				kind: "polygon",
				ring: rect(2.3655, 48.8556, 140, 140),
			},
		},
		{
			// rotated rectangle
			label: "Champ de Mars",
			category: "district",
			shape: {
				kind: "polygon",
				ring: rect(2.299, 48.8548, 1040, 230, -50),
			},
		},
		{
			label: "Lille",
			category: "region",
			shape: {
				kind: "circle",
				x: 3.06,
				y: 50.63,
				radius: 8000,
			},
		},
	];
	return list.map((f, id) => ({
		...f,
		id,
	}));
}

/**
 * Random shapes over France: 1/3 circles, 1/6 rectangles, 1/2 polygons (6 to 48 vertices, half
 * concave)
 */
function random(count: number, seed = 1): Area[] {
	const rnd = prng(seed);
	const categories: Category[] = [
		"district",
		"place",
		"region",
	];
	const out: Area[] = [];
	for (let id = 0; id < count; id++) {
		const x = -4.5 + rnd() * 12.5;
		const y = 42.5 + rnd() * 8.5;
		const meters = 100 + rnd() ** 3 * 3000;
		const category = categories[id % 3] as Category;
		let shape: KnShape;
		const pick = rnd();
		if (pick < 1 / 3) {
			shape = {
				kind: "circle",
				x,
				y,
				radius: meters,
			};
		} else if (pick < 1 / 2) {
			shape = {
				kind: "polygon",
				ring: rect(x, y, meters * 2, meters * (0.5 + rnd() * 1.5), rnd() * 180),
			};
		} else {
			const n = 6 + Math.floor(rnd() * 43);
			const concave = rnd() < 0.5;
			const deg = meters / 111_000;
			shape = {
				kind: "polygon",
				ring: Array.from(
					{
						length: n,
					},
					(_, i) => {
						const a = (2 * Math.PI * i) / n;
						const r = deg * (concave ? 0.4 + rnd() * 0.6 : 1);
						return {
							x: x + (r * Math.cos(a)) / Math.cos((y * Math.PI) / 180),
							y: y + r * Math.sin(a),
						};
					},
				),
			};
		}
		out.push({
			id,
			label: `${category} ${id}`,
			category,
			shape,
		});
	}
	return out;
}

function surface(a: Area): string {
	const m2 = a.shape.kind === "circle" ? Math.PI * a.shape.radius ** 2 : ringArea(a.shape.ring);
	return m2 >= 1e6 ? `${(m2 / 1e6).toFixed(2)} km²` : `${(m2 / 1e4).toFixed(2)} ha`;
}

function vertices(list: readonly Area[]): number {
	return list.reduce((s, f) => s + (f.shape.kind === "polygon" ? f.shape.ring.length : 0), 0);
}

const map = await setupMap();
let areas: Area[] = [];
let selected: Area | null = null;
let editor: {
	readonly item: Area;
	readonly native: google.maps.Polygon | google.maps.Circle;
} | null = null;

const hover = document.querySelector("#hover") as HTMLElement;
const editBtn = document.querySelector("#edit") as HTMLButtonElement;
const saveBtn = document.querySelector("#save") as HTMLButtonElement;
const cancelBtn = document.querySelector("#cancel") as HTMLButtonElement;

const shapes = new KnShapeLayer<Area>(map, {
	color: (f) => COLORS[f.category],
	onClick: (e) => {
		if (editor) {
			return;
		}
		selected = e.item;
		editBtn.disabled = false;
		const nested = e.latLng
			? shapes.getAt({
					x: e.latLng.lng(),
					y: e.latLng.lat(),
				})
			: [];
		info(
			`Selected <b>${e.item.label}</b>. Shapes at this position (smallest first): ${nested
				.map((f) => f.label)
				.join(" ⊂ ")}`,
		);
	},
	onHover: (e) => {
		hover.textContent = e ? `${e.item.label} (${e.item.category})` : "";
	},
	infoWindow: (e) => `<b>${e.item.label}</b><br>${e.item.category} · ${surface(e.item)}`,
});

/** Load and measure: load time and longest frame (a freeze shows up as a long frame) */
async function load(list: Area[], fit = true): Promise<void> {
	areas = list;
	selected = null;
	editBtn.disabled = true;
	let longest = 0;
	let last = -1;
	let running = true;
	const loop = (now: number): void => {
		if (last >= 0) {
			longest = Math.max(longest, now - last);
		}
		last = now;
		if (running) {
			requestAnimationFrame(loop);
		}
	};
	requestAnimationFrame(loop);
	const t = performance.now();
	await shapes.load(list, {
		fit,
	});
	const ms = performance.now() - t;
	// two frames: the shapes are uploaded and drawn
	await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
	running = false;
	info(
		`${list.length.toLocaleString("en")} shapes (${vertices(list).toLocaleString("en")} vertices) loaded in ${ms.toFixed(0)} ms, longest frame ${longest.toFixed(0)} ms`,
	);
}

const volumes: [
	string,
	number,
][] = [
	[
		"Demo",
		0,
	],
	[
		"1k",
		1000,
	],
	[
		"10k",
		10_000,
	],
	[
		"50k",
		50_000,
	],
];
const box = document.querySelector("#volumes") as HTMLElement;
for (const [label, count] of volumes) {
	const b = document.createElement("button");
	b.type = "button";
	b.textContent = label;
	b.onclick = async () => {
		if (editor) {
			stopEdit(false);
		}
		for (const o of box.querySelectorAll("button")) {
			o.classList.toggle("active", o === b);
		}
		info(`Generating ${label} shapes…`);
		await new Promise((r) => setTimeout(r, 20));
		await load(count === 0 ? demo() : random(count, count));
	};
	box.append(b);
}

(document.querySelector("#labels") as HTMLInputElement).onchange = (e) => {
	shapes.setOptions({
		labels: (e.target as HTMLInputElement).checked ? {} : false,
	});
};
(document.querySelector("#noworker") as HTMLInputElement).onchange = (e) => {
	shapes.setOptions({
		worker: (e.target as HTMLInputElement).checked ? false : "auto",
	});
};

// -------------------------------------------------------------------------------------------------
// Editing with the native shapes of the Maps API (the Drawing Library is no longer available)
// -------------------------------------------------------------------------------------------------

editBtn.onclick = () => {
	const item = selected;
	if (!item || editor) {
		return;
	}
	const color = COLORS[item.category];
	const common = {
		map,
		editable: true,
		draggable: true,
		strokeColor: color,
		strokeWeight: 2,
		fillColor: color,
		fillOpacity: 0.25,
		zIndex: 10,
	};
	let native: google.maps.Polygon | google.maps.Circle;
	if (item.shape.kind === "circle") {
		native = new google.maps.Circle({
			...common,
			center: {
				lat: item.shape.y,
				lng: item.shape.x,
			},
			radius: item.shape.radius,
		});
	} else {
		const polygon = new google.maps.Polygon({
			...common,
			paths: item.shape.ring.map((p) => ({
				lat: p.y,
				lng: p.x,
			})),
		});
		// right click on a vertex: remove it (a polygon keeps 3 vertices)
		polygon.addListener("contextmenu", (e: google.maps.PolyMouseEvent) => {
			const path = polygon.getPath();
			if (e.vertex !== undefined && path.getLength() > 3) {
				path.removeAt(e.vertex);
			}
		});
		native = polygon;
	}
	// the WebGL shape is hidden while the native one edits it
	shapes.setHidden(item, true);
	editor = {
		item,
		native,
	};
	editBtn.hidden = true;
	saveBtn.hidden = false;
	cancelBtn.hidden = false;
	info(`Editing <b>${item.label}</b>: drag the handles, then save`);
};

function stopEdit(keep: boolean): void {
	if (!editor) {
		return;
	}
	editor.native.setMap(null);
	if (!keep) {
		shapes.setHidden(editor.item, false);
	}
	editor = null;
	editBtn.hidden = false;
	saveBtn.hidden = true;
	cancelBtn.hidden = true;
}

saveBtn.onclick = async () => {
	if (!editor) {
		return;
	}
	const { item, native } = editor;
	let shape: KnShape;
	if (native instanceof google.maps.Circle) {
		const c = native.getCenter();
		if (!c) {
			return;
		}
		shape = {
			kind: "circle",
			x: c.lng(),
			y: c.lat(),
			radius: native.getRadius(),
		};
	} else {
		const edited = native
			.getPath()
			.getArray()
			.map((ll) => ({
				x: ll.lng(),
				y: ll.lat(),
			}));
		if (ringSelfIntersects(edited)) {
			info("The polygon crosses itself: fix it before saving");
			return;
		}
		shape = {
			kind: "polygon",
			ring: edited,
		};
	}
	// a new item with a new shape object: only this shape is rebuilt by load()
	const next: Area = {
		...item,
		shape,
	};
	stopEdit(true);
	const t = performance.now();
	areas = areas.map((f) => (f === item ? next : f));
	await shapes.load(areas, {
		fit: false,
	});
	selected = next;
	editBtn.disabled = false;
	info(
		`<b>${next.label}</b> saved (${surface(next)}), ${areas.length.toLocaleString("en")} shapes reloaded in ${(performance.now() - t).toFixed(0)} ms`,
	);
};

cancelBtn.onclick = () => {
	stopEdit(false);
	info("Edit cancelled");
};

// frame time of the WebGL overlay
const overlay = KnOverlay.for(map);
Object.assign(window, {
	knShapes: shapes,
});
const fps = document.querySelector("#fps") as HTMLElement;
setInterval(() => {
	fps.textContent = `last frame rendered in ${overlay.frameTime.toFixed(2)} ms`;
}, 250);

(box.querySelector("button") as HTMLButtonElement).classList.add("active");
await load(demo());
