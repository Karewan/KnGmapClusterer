/**
 * Precision of project() (shaders.ts) on the GPU: the vertex shader built from the real COMMON
 * writes project(hi, lo) with transform feedback, compared to the same projection in double on the
 * CPU. No map: the page only needs WebGL2.
 *
 * Expected: 0.000 px everywhere. The 5.1.1 projection is measured as a reference: about 12 px at
 * zoom 20 on the Metal backend (Safari, Chromium on macOS), whose compiler reassociates its sum,
 * and about 13 px at zoom 20 on a copy of the world near the antimeridian, on every GPU.
 */

import { latY, lngX } from "../src/core/mercator.ts";
import { writePos } from "../src/render/gl/instances.ts";
import { COMMON } from "../src/render/gl/shaders.ts";

const ZOOMS = [
	16,
	18,
	20,
];
/** max error accepted (CSS px) */
const TOLERANCE = 0.01;
/** points per segment */
const N = 64;

interface Place {
	readonly name: string;
	/** lng, lat of the start and end of a segment (about 3500 px long at zoom 20) */
	readonly a: readonly [
		number,
		number,
	];
	readonly b: readonly [
		number,
		number,
	];
	/** copy of the world the segment is drawn in (default 0) */
	readonly offset?: number;
	/** position of the view center from the middle of the segment, CSS px (default 123.4, -56.7) */
	readonly center?: readonly [
		number,
		number,
	];
}

const PLACES: readonly Place[] = [
	{
		name: "Nancy",
		a: [
			6.354,
			48.625,
		],
		b: [
			6.3548,
			48.6218,
		],
	},
	{
		name: "Tokyo",
		a: [
			139.6917,
			35.6895,
		],
		b: [
			139.6925,
			35.6863,
		],
	},
	{
		name: "Sydney",
		a: [
			151.2093,
			-33.8688,
		],
		b: [
			151.2101,
			-33.872,
		],
	},
	{
		// west of the antimeridian, seen from a view centered east of it (x in [0, 1) as given by
		// Google): drawn in the copy -1 of the world
		name: "Antimeridian (Fiji)",
		a: [
			179.9987,
			-17.8,
		],
		b: [
			179.9995,
			-17.8032,
		],
		offset: -1,
		center: [
			2000,
			-56.7,
		],
	},
];

const MAIN = /* glsl */ `
in vec2 a_hi;
in vec2 a_lo;
out vec2 v_out;
void main() {
	v_out = PROJECT(a_hi, a_lo);
	gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
}
`;

/** Projection of 5.1.1 (reference): sum reassociated by the Metal compiler, world offset added
 * after the subtraction of the center */
const PROJECT_5_1_1 = /* glsl */ `
uniform float u_worldOffset;
vec2 project511(vec2 hi, vec2 lo) {
	vec2 d = (hi - u_centerHi) + (lo - u_centerLo);
	d.x += u_worldOffset;
	return d * u_scale;
}
`;

/** Scratch of the center split: x high, y high, x low, y low */
const centerParts = new Float32Array(4);

const VARIANTS: readonly {
	readonly name: string;
	readonly vs: string;
	/** the result must be within TOLERANCE */
	readonly checked: boolean;
	/** center uniforms for a view center (cx, cy) and a copy of the world */
	readonly center: (
		gl: WebGL2RenderingContext,
		p: WebGLProgram,
		cx: number,
		cy: number,
		offset: number,
	) => void;
}[] = [
	{
		name: "project() (current)",
		vs: COMMON + MAIN.replace("PROJECT", "project"),
		checked: true,
		// as Renderer.setCenter(): the center of the copy shifted in double, split by writePos
		center: (gl, p, cx, cy, offset) => {
			const c = centerParts;
			writePos(c, 0, cx - offset, cy);
			gl.uniform2f(gl.getUniformLocation(p, "u_centerHi"), c[0] as number, c[1] as number);
			gl.uniform2f(gl.getUniformLocation(p, "u_centerLo"), c[2] as number, c[3] as number);
		},
	},
	{
		name: "5.1.1 projection (reference)",
		vs: COMMON + PROJECT_5_1_1 + MAIN.replace("PROJECT", "project511"),
		checked: false,
		center: (gl, p, cx, cy, offset) => {
			const cxHi = Math.fround(cx);
			const cyHi = Math.fround(cy);
			gl.uniform2f(gl.getUniformLocation(p, "u_centerHi"), cxHi, cyHi);
			gl.uniform2f(gl.getUniformLocation(p, "u_centerLo"), cx - cxHi, cy - cyHi);
			gl.uniform1f(gl.getUniformLocation(p, "u_worldOffset"), offset);
		},
	},
];

const FS = /* glsl */ `#version 300 es
precision highp float;
out vec4 o_color;
void main() {
	o_color = vec4(1.0);
}
`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
	const s = gl.createShader(type) as WebGLShader;
	gl.shaderSource(s, source);
	gl.compileShader(s);
	if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
		throw new Error(gl.getShaderInfoLog(s) ?? "compile error");
	}
	return s;
}

function createProgram(gl: WebGL2RenderingContext, vs: string): WebGLProgram {
	const p = gl.createProgram() as WebGLProgram;
	gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
	gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FS));
	gl.transformFeedbackVaryings(
		p,
		[
			"v_out",
		],
		gl.SEPARATE_ATTRIBS,
	);
	gl.linkProgram(p);
	if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
		throw new Error(gl.getProgramInfoLog(p) ?? "link error");
	}
	return p;
}

/** World positions of a segment of a place */
function segment(place: Place): Float64Array {
	const ax = lngX(place.a[0]);
	const ay = latY(place.a[1]);
	const bx = lngX(place.b[0]);
	const by = latY(place.b[1]);
	const pts = new Float64Array(N * 2);
	for (let i = 0; i < N; i++) {
		const t = i / (N - 1);
		pts[2 * i] = ax + (bx - ax) * t;
		pts[2 * i + 1] = ay + (by - ay) * t;
	}
	return pts;
}

/**
 * Max distance (CSS px) between the projection on the GPU and in double
 * @param cx world position of the view center
 * @param offset copy of the world the points are drawn in
 */
function maxError(
	gl: WebGL2RenderingContext,
	p: WebGLProgram,
	variant: (typeof VARIANTS)[number],
	pts: Float64Array,
	cx: number,
	cy: number,
	offset: number,
	scale: number,
): number {
	gl.useProgram(p);
	// positions split by writePos (as in the instance buffers): x high, y high, x low, y low
	const data = new Float32Array(N * 4);
	for (let i = 0; i < N; i++) {
		writePos(data, 4 * i, pts[2 * i] as number, pts[2 * i + 1] as number);
	}

	const vao = gl.createVertexArray();
	gl.bindVertexArray(vao);
	const input = gl.createBuffer() as WebGLBuffer;
	gl.bindBuffer(gl.ARRAY_BUFFER, input);
	gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
	for (const [name, offset] of [
		[
			"a_hi",
			0,
		],
		[
			"a_lo",
			8,
		],
	] as const) {
		const loc = gl.getAttribLocation(p, name);
		gl.enableVertexAttribArray(loc);
		gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 16, offset);
	}

	// view uniforms as Renderer.setViewUniforms() sets them
	variant.center(gl, p, cx, cy, offset);
	gl.uniform1f(gl.getUniformLocation(p, "u_scale"), scale);
	gl.uniform1f(gl.getUniformLocation(p, "u_one"), 1);

	const out = gl.createBuffer() as WebGLBuffer;
	gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, out);
	gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, N * 8, gl.STATIC_READ);
	const tf = gl.createTransformFeedback();
	gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
	gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, out);
	gl.enable(gl.RASTERIZER_DISCARD);
	gl.beginTransformFeedback(gl.POINTS);
	gl.drawArrays(gl.POINTS, 0, N);
	gl.endTransformFeedback();
	gl.disable(gl.RASTERIZER_DISCARD);
	gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
	gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);

	const res = new Float32Array(N * 2);
	gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, out);
	gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, res);
	gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, null);

	let max = 0;
	for (let i = 0; i < N; i++) {
		const ex = ((pts[2 * i] as number) + offset - cx) * scale;
		const ey = ((pts[2 * i + 1] as number) - cy) * scale;
		max = Math.max(
			max,
			Math.hypot((res[2 * i] as number) - ex, (res[2 * i + 1] as number) - ey),
		);
	}

	gl.bindVertexArray(null);
	gl.deleteVertexArray(vao);
	gl.deleteTransformFeedback(tf);
	gl.deleteBuffer(input);
	gl.deleteBuffer(out);
	return max;
}

function cell(row: HTMLTableRowElement, text: string, className = ""): void {
	const td = row.insertCell();
	td.textContent = text;
	td.className = className;
}

function run(): void {
	const status = document.querySelector("#status") as HTMLElement;
	const table = document.querySelector("#results") as HTMLTableElement;
	const gl = document.createElement("canvas").getContext("webgl2");
	if (!gl) {
		status.textContent = "WebGL2 is not available";
		status.className = "fail";
		return;
	}
	const dbg = gl.getExtension("WEBGL_debug_renderer_info");
	const renderer = String(
		gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? "unknown",
	);
	(document.querySelector("#renderer") as HTMLElement).textContent = renderer;

	const head = table.createTHead().insertRow();
	for (const h of [
		"Variant",
		"Place",
		...ZOOMS.map((z) => `Zoom ${z}`),
	]) {
		const th = document.createElement("th");
		th.textContent = h;
		head.append(th);
	}

	const body = table.createTBody();
	let failed = 0;
	for (const v of VARIANTS) {
		const p = createProgram(gl, v.vs);
		for (const place of PLACES) {
			const pts = segment(place);
			const row = body.insertRow();
			cell(row, v.name, v.checked ? "" : "muted");
			cell(row, place.name);
			const offset = place.offset ?? 0;
			const [px, py] = place.center ?? [
				123.4,
				-56.7,
			];
			for (const zoom of ZOOMS) {
				const scale = 256 * 2 ** zoom;
				// view center near the points, off the pixel grid
				const mid = N / 2;
				const cx = (pts[2 * mid] as number) + offset + px / scale;
				const cy = (pts[2 * mid + 1] as number) + py / scale;
				const err = maxError(gl, p, v, pts, cx, cy, offset, scale);
				const ok = err <= TOLERANCE;
				if (v.checked && !ok) {
					failed++;
				}
				cell(row, `${err.toFixed(3)} px`, v.checked ? (ok ? "ok" : "fail") : "muted");
			}
		}
		gl.deleteProgram(p);
	}

	status.textContent =
		failed === 0
			? `OK: project() within ${TOLERANCE} px of the double projection`
			: `FAIL: ${failed} measures above ${TOLERANCE} px`;
	status.className = failed === 0 ? "ok" : "fail";
}

try {
	run();
} catch (e) {
	const status = document.querySelector("#status") as HTMLElement;
	status.textContent = `Error: ${e instanceof Error ? e.message : String(e)}`;
	status.className = "fail";
}
