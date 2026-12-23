/**
 * easyEdaDrawing - Reads the symbol and footprint drawings EasyEDA publishes for a JLCPCB
 * part (as SVG) into plain numbers: which pin is on which pad, and where the pads are.
 * Pure text processing, so the server function and tests can use it without a page.
 *
 * A wrong pad makes a dead board, so anything not understood about the copper or the
 * holes fails the whole drawing. Silkscreen that is not understood is only left out.
 *
 * Result, in mil with y up and 0,0 at the middle of the pads:
 *   { title, manufacturer, value, pins: [{ num, name }],
 *     pads: [{ num, layer, shape, x, y, w, h, angle, plated, hole? }],
 *     holes: [{ x, y, r }], silk: [{ width, points: [[x, y]], fill? }] }
 */

const SYMBOL = 2;
const FOOTPRINT = 4;
const SYMBOL_UNIT = 6;      // one section of a part drawn in several, like half a dual op-amp
const MIL = 10;             // drawings are in units of 10 mil
const PAD_LAYERS = { 1: 1, 2: 2, 11: 12 }; // top, bottom, all: drawing's number to EasyEDA Pro's
const SILK_LAYER = '3';
const MAX_ITEMS = 2000;

export class DrawingError extends Error {}

/**
 * @param {Array<{ docType: number, svg: string }>} drawings - The `result` EasyEDA gives
 * @returns {null | Object} null if the part has no footprint drawing
 * @throws {DrawingError} if there is one but it cannot be read safely
 */
export function parseDrawings(drawings) {
    const list = Array.isArray(drawings) ? drawings.filter(d => typeof d?.svg === 'string') : [];
    const footprint = list.find(d => d.docType === FOOTPRINT);
    if (!footprint) return null;
    return {
        ...readFootprint(footprint.svg),
        manufacturer: readProperty(list, 'Manufacturer'),
        value: readProperty(list, 'Value'),
        pins: readPins(list)
    };
}

/** From the symbol's properties, a list of names and values split by backticks; '' if not given */
function readProperty(list, name) {
    for (const { svg } of list.filter(d => d.docType === SYMBOL || d.docType === SYMBOL_UNIT)) {
        const fields = decode(svg.match(/ c_para="([^"]*)"/)?.[1] ?? '').split('`');
        for (let i = 0; i + 1 < fields.length; i += 2) {
            if (fields[i] === name) return fields[i + 1].trim().slice(0, 120);
        }
    }
    return '';
}

function readPins(list) {
    const pins = new Map();
    // A part can come both whole and in sections, spelled differently: "1OUT" and "OUT1"
    const letters = (name) => [...name.toUpperCase()].sort().join('');
    const symbols = [SYMBOL, SYMBOL_UNIT].flatMap(type => list.filter(d => d.docType === type));
    for (const { svg } of symbols) {
        for (const { body } of groups(svg, 'part_pin')) {
            // Always two labels, the name and then the number, even when they are hidden
            const texts = [...body.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map(m => decode(m[1]).trim());
            const [name, num] = texts;
            if (texts.length !== 2 || !num) throw new DrawingError('Symbol pin not understood');
            if (!pins.has(num)) pins.set(num, name);
            else if (letters(pins.get(num)) !== letters(name)) throw new DrawingError(`Pin ${num} has two names`);
        }
    }
    return [...pins].map(([num, name]) => ({ num, name }));
}

function readFootprint(svg) {
    const pads = groups(svg, 'part_pad').map(readPad);
    if (!pads.length || pads.length > MAX_ITEMS) throw new DrawingError('No usable pads');
    const holes = groups(svg, 'part_hole').map(({ body }) => {
        const circle = tags(body).find(t => t.tag === 'circle');
        if (!circle) throw new DrawingError('Hole not understood');
        return { x: number(circle.cx), y: number(circle.cy), r: number(circle.r) + number(circle['stroke-width'] ?? 0) / 2 };
    });

    const rest = svg.replace(/<g\b[^>]*c_partid="part_\w+"[^>]*>[\s\S]*?<\/g>/g, '');
    const silk = [];
    for (const tag of tags(rest)) {
        // Regions that are not filled artwork are cut out of the board
        if (tag.tag === 'path' && tag.type && tag.type !== 'solid') throw new DrawingError('Board cutouts are not supported');
        if (tag.layerid !== SILK_LAYER || silk.length >= MAX_ITEMS) continue;
        const stroke = readStroke(tag);
        if (stroke) silk.push(stroke);
    }

    // Move to the middle of the pads and turn y up
    const reach = pads.map(p => Math.hypot(p.w, p.h) / 2);
    const middle = (axis) => {
        // For the usual upright pads their real extent, otherwise the pad centers
        const upright = pads.every(p => p.angle % 90 === 0);
        const half = (p) => (!upright ? 0 : ((p.angle % 180 === 0) === (axis === 'x') ? p.w : p.h) / 2);
        return (Math.min(...pads.map(p => p[axis] - half(p))) + Math.max(...pads.map(p => p[axis] + half(p)))) / 2;
    };
    const origin = { x: middle('x'), y: middle('y') };
    if (!reach.every(r => r > 0)) throw new DrawingError('Pad without a size');
    const X = (x) => mil(x - origin.x);
    const Y = (y) => mil(origin.y - y);
    const title = svg.match(/c_para="[^"]*?package`([^`"]*)`/)?.[1];
    return {
        title: decode(title || 'Footprint').slice(0, 120),
        pads: pads.map(p => ({
            ...p, x: X(p.x), y: Y(p.y), w: mil(p.w), h: mil(p.h),
            ...(p.hole ? { hole: { ...p.hole, w: mil(p.hole.w), h: mil(p.hole.h) } } : {})
        })),
        holes: holes.map(h => ({ x: X(h.x), y: Y(h.y), r: mil(h.r) })),
        silk: silk.map(s => ({ ...s, width: mil(s.width), points: s.points.map(([x, y]) => [X(x), Y(y)]) }))
    };
}

function readPad({ attrs, body }) {
    const layer = PAD_LAYERS[attrs.layerid];
    const num = decode(attrs.number || '').trim();
    if (!layer || !num) throw new DrawingError('Pad not understood');
    const parts = tags(body);
    const holeTag = parts.find(t => t.c_padhole);
    // The mask and paste shapes carry a layer of their own; the copper does not
    const copper = parts.filter(t => !t.c_padhole && !t.layerid);
    if (copper.length !== 1) throw new DrawingError(`Pad ${num} not understood`);
    const shape = readShape(copper[0]);
    if (!shape) throw new DrawingError(`Pad ${num} has a shape that is not supported`);

    const pad = { num, layer, ...shape, plated: (attrs.plated ?? 'Y') !== 'N' };
    const hole = holeTag && readShape(holeTag, true);
    if (hole && hole.w > 0) {
        if (layer !== PAD_LAYERS[11]) throw new DrawingError(`Pad ${num} has a hole on one side only`);
        if (Math.hypot(hole.x - pad.x, hole.y - pad.y) > 0.05) throw new DrawingError(`Pad ${num} has its hole off center`);
        pad.hole = { shape: hole.shape === 'ELLIPSE' ? 'ROUND' : 'SLOT', w: hole.w, h: hole.h, angle: hole.shape === 'ELLIPSE' ? 0 : turn(hole.angle - pad.angle) };
    } else if (layer === PAD_LAYERS[11]) {
        throw new DrawingError(`Pad ${num} has no hole`);
    }
    return pad;
}

/** Sizes and angle are taken from the outline itself, not from the attributes describing it */
function readShape(tag, isHole = false) {
    if (tag.tag === 'circle' || tag.tag === 'ellipse') {
        const rx = number(tag.rx ?? tag.r);
        const ry = number(tag.ry ?? tag.r);
        if (tag.transform && rx !== ry) return null;
        return { shape: 'ELLIPSE', x: number(tag.cx), y: number(tag.cy), w: 2 * rx, h: 2 * ry, angle: 0 };
    }
    const points = pointList(tag.points);
    if (tag.tag === 'polyline' && points.length === 2) {
        const [a, b] = points;
        const width = number(tag['stroke-width']);
        const length = distance(a, b);
        const at = { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 };
        if (length < 1e-3) return { shape: 'ELLIPSE', ...at, w: width, h: width, angle: 0 };
        return { shape: 'OVAL', ...at, w: length + width, h: width, angle: direction(a, b) };
    }
    if (tag.tag === 'polygon' && !isHole) {
        if (points.length === 5 && distance(points[0], points[4]) < 1e-3) points.pop();
        if (points.length !== 4) return null;
        const [a, b, c, d] = points;
        const w = distance(a, b);
        const h = distance(b, c);
        // A rectangle has equal opposite sides and equal diagonals
        const off = [w - distance(c, d), h - distance(d, a), distance(a, c) - distance(b, d)];
        if (off.some(v => Math.abs(v) > 0.02)) return null;
        return { shape: 'RECT', x: (a[0] + c[0]) / 2, y: (a[1] + c[1]) / 2, w, h, angle: direction(a, b) };
    }
    return null;
}

function readStroke(tag) {
    try {
        const width = number(tag['stroke-width'] ?? 0);
        if (tag.tag === 'polyline') return { width, points: pointList(tag.points) };
        if (tag.tag === 'circle') {
            const [cx, cy, r] = [number(tag.cx), number(tag.cy), number(tag.r)];
            const points = Array.from({ length: 25 }, (_, i) => {
                const angle = (i % 24) * Math.PI / 12;
                return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
            });
            return { width, points };
        }
        if (tag.tag === 'path') {
            const points = pathPoints(tag.d);
            return points && { width, points, ...(tag.type === 'solid' ? { fill: true } : {}) };
        }
    } catch (error) {
        if (!(error instanceof DrawingError)) throw error;
    }
    return null;
}

/** The points of a single path of lines and arcs, arcs as short chords; null for anything else */
function pathPoints(d) {
    const tokens = String(d || '').match(/[a-z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || [];
    const points = [];
    let command = '';
    let i = 0;
    const next = () => number(tokens[i++]);
    while (i < tokens.length) {
        if (/^[a-z]$/i.test(tokens[i])) command = tokens[i++];
        const from = points[points.length - 1];
        if (command === 'Z' || command === 'z') {
            if (i < tokens.length) return null;
            if (points.length) points.push([...points[0]]);
        } else if (command === 'M' && !points.length) {
            points.push([next(), next()]);
            command = 'L';
        } else if (command === 'L' && from) {
            points.push([next(), next()]);
        } else if (command === 'A' && from) {
            const [rx, ry, , large, sweep] = [next(), next(), next(), next(), next()];
            const to = [next(), next()];
            if (Math.abs(rx - ry) > 1e-3) return null;
            points.push(...arcPoints(from, to, rx, large !== 0, sweep !== 0));
        } else {
            return null;
        }
    }
    return points.length > 1 ? points : null;
}

/** Points along a circular SVG arc, without its start */
function arcPoints(from, to, radius, large, sweep) {
    const chord = distance(from, to);
    if (chord < 1e-6) return [to];
    const r = Math.max(radius, chord / 2);
    const rise = Math.sqrt(Math.max(0, r * r - chord * chord / 4)) * (large === sweep ? -1 : 1);
    const [ux, uy] = [(to[0] - from[0]) / chord, (to[1] - from[1]) / chord];
    const center = [(from[0] + to[0]) / 2 - uy * rise, (from[1] + to[1]) / 2 + ux * rise];
    const start = Math.atan2(from[1] - center[1], from[0] - center[0]);
    let span = Math.atan2(to[1] - center[1], to[0] - center[0]) - start;
    if (sweep && span < 0) span += 2 * Math.PI;
    if (!sweep && span > 0) span -= 2 * Math.PI;
    const steps = Math.max(2, Math.ceil(Math.abs(span) / (Math.PI / 12)));
    return Array.from({ length: steps }, (_, k) => {
        if (k === steps - 1) return to;
        const angle = start + span * (k + 1) / steps;
        return [center[0] + r * Math.cos(angle), center[1] + r * Math.sin(angle)];
    });
}

// ==================== Markup ====================

/** Groups of one kind: the innermost ones, as the whole drawing may sit in a group too */
function groups(svg, kind) {
    const found = [...svg.matchAll(/<g\b([^>]*)>((?:(?!<g\b)[\s\S])*?)<\/g>/g)]
        .map(m => ({ attrs: attributes(m[1]), body: m[2] }))
        .filter(g => g.attrs.c_partid === kind);
    // Never lose a pad or pin without noticing (the space leaves out the stylesheet's selectors)
    if (found.length !== svg.split(` c_partid="${kind}"`).length - 1) throw new DrawingError('Drawing not understood');
    return found;
}

function tags(markup) {
    return [...markup.matchAll(/<(polyline|polygon|path|circle|ellipse|rect)\b([^>]*)>/g)]
        .map(m => ({ ...attributes(m[2]), tag: m[1] }));
}

function attributes(text) {
    return Object.fromEntries([...text.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map(m => [m[1], m[2]]));
}

function decode(text) {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    return text.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (all, hex, dec, name) => {
        if (name) return named[name.toLowerCase()];
        const code = hex ? parseInt(hex, 16) : Number(dec);
        return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    });
}

function number(text) {
    const value = typeof text === 'number' ? text : Number.parseFloat(text);
    if (!Number.isFinite(value) || Math.abs(value) > 1e6) throw new DrawingError('Bad number in the drawing');
    return value;
}

function pointList(text) {
    const values = String(text || '').trim().split(/[\s,]+/).map(number);
    if (values.length < 4 || values.length % 2) throw new DrawingError('Bad outline in the drawing');
    return Array.from({ length: values.length / 2 }, (_, i) => [values[2 * i], values[2 * i + 1]]);
}

const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
/** Counterclockwise angle of a line, 0 to 180, for y down points */
const direction = (a, b) => turn(Math.atan2(a[1] - b[1], b[0] - a[0]) * 180 / Math.PI);
const turn = (angle) => (Math.round((((angle % 180) + 180) % 180) * 100) / 100) % 180;
const mil = (v) => Math.round(v * MIL * 1000) / 1000 || 0;
