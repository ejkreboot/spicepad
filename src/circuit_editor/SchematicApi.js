/**
 * Schematic editing for window.spicepad: place parts and subcircuits, draw and
 * delete wires, and read the circuit's connectivity. Installed by AutomationApi.js.
 *
 * Coordinates are world units; the editor grid is 10. A part's x/y is the top-left
 * corner of its unrotated symbol, as in saved circuits; pass `anchor` to place one
 * of its pins at the point instead.
 *
 * Pins are named "<designator>.<pin id or name>", e.g. "R1.1", "R1.A", "Q2.B".
 * Each edit is one undo step and is saved to local storage, like an edit in the UI.
 */
import { createComponentFromDefinition } from './Component.js';

const EPS = 0.001;
const ROTATIONS = [0, 90, 180, 270];
// The palette's "Subcircuit" entry, which asks for .subckt text when placed
const SUBCIRCUIT_PLACEHOLDER = 'custom_subcircuit';

const isNetFlag = (c) => Boolean(c?.meta?.isNetFlag || c?.meta?.definition?.isNetFlag);
const isGround = (c) => Boolean(c?.meta?.isGround || c?.meta?.definition?.isGround);
const isLabel = (c) => isNetFlag(c) || isGround(c); // name a net; emit no SPICE element
const isSubcircuitDef = (d) => d?.componentType === 'subcircuit';
const designatorOf = (c) => c?.meta?.designatorText || c?.name || c?.id;
const same = (a, b) => Math.abs(a - b) < EPS;
const samePoint = (p, q) => same(p.x, q.x) && same(p.y, q.y);
const clone = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));
const compareNets = (a, b) => (a === '0' ? -1 : b === '0' ? 1 : a.localeCompare(b, undefined, { numeric: true }));

// p lies on segment a-b, excluding its ends (segments are horizontal or vertical)
function strictlyInside(p, a, b) {
    if (same(a.x, b.x)) {
        return same(p.x, a.x) && p.y > Math.min(a.y, b.y) + EPS && p.y < Math.max(a.y, b.y) - EPS;
    }
    if (same(a.y, b.y)) {
        return same(p.y, a.y) && p.x > Math.min(a.x, b.x) + EPS && p.x < Math.max(a.x, b.x) - EPS;
    }
    return false;
}

// p lies on segment a-b, ends included
function onSegment(p, a, b) {
    return samePoint(p, a) || samePoint(p, b) || strictlyInside(p, a, b);
}

const isHorizontal = (a, b) => same(a.y, b.y) && !same(a.x, b.x);
const isVertical = (a, b) => same(a.x, b.x) && !same(a.y, b.y);

// Where the interiors of a horizontal and a vertical segment cross, if they do
function crossingPoint(a, b, c, d) {
    let h, v;
    if (isHorizontal(a, b) && isVertical(c, d)) [h, v] = [[a, b], [c, d]];
    else if (isVertical(a, b) && isHorizontal(c, d)) [h, v] = [[c, d], [a, b]];
    else return null;
    const p = { x: v[0].x, y: h[0].y };
    return strictlyInside(p, h[0], h[1]) && strictlyInside(p, v[0], v[1]) ? p : null;
}

// Collinear segments sharing more than a point
function overlaps(a, b, c, d) {
    if (isHorizontal(a, b) && isHorizontal(c, d) && same(a.y, c.y)) {
        return Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) > EPS;
    }
    if (isVertical(a, b) && isVertical(c, d) && same(a.x, c.x)) {
        return Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)) > EPS;
    }
    return false;
}

// Corner points of an orthogonal route from a to b: 'auto' puts the longer leg first,
// as the wire tool does; 'hv' goes horizontal first, 'vh' vertical first
function routeCorner(a, b, route) {
    if (same(a.x, b.x) || same(a.y, b.y)) return null;
    const horizontalFirst = route === 'hv' || (route !== 'vh' && Math.abs(b.x - a.x) >= Math.abs(b.y - a.y));
    return horizontalFirst ? { x: b.x, y: a.y } : { x: a.x, y: b.y };
}

function parsePoint(spec, what) {
    const raw = Array.isArray(spec) ? { x: spec[0], y: spec[1] } : spec;
    const x = Number(raw?.x);
    const y = Number(raw?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error(`${what} needs numeric x and y, e.g. { x: 100, y: 50 } or [100, 50].`);
    }
    return { x, y };
}

export function createSchematicApi(app) {
    const cm = app.componentManager;
    const graph = app.wireGraph;
    const gridSize = () => app.viewport?.gridSize || 10;
    const snapValue = (v) => Math.round(v / gridSize()) * gridSize();
    const library = () => app.libraryManager?.componentLibrary || {};

    // ---------------------------------------------------------------- lookups

    const findPart = (ref) => {
        if (ref && typeof ref === 'object') ref = ref.id ?? ref.designator;
        const key = String(ref ?? '').trim();
        if (!key) throw new Error('Name a part by designator (e.g. "R1") or by the id addPart returned.');
        const byId = cm.components.find((c) => c.id === key);
        if (byId) return byId;
        const named = cm.components.filter((c) => String(designatorOf(c)).toUpperCase() === key.toUpperCase());
        const parts = named.filter((c) => !isLabel(c));
        if (parts.length === 1) return parts[0];
        if (parts.length > 1) {
            throw new Error(`More than one part is named ${key}; use an id instead: ${parts.map((c) => c.id).join(', ')}.`);
        }
        if (named.length === 1) return named[0];
        if (named.length > 1) {
            throw new Error(`${named.length} net flags or grounds are named ${key}; use the id of one: ${named.map((c) => c.id).join(', ')}.`);
        }
        throw new Error(`No part named ${key}.`);
    };

    const pinList = (c) => c.pins.map((p) => (p.name && p.name !== p.id ? `${p.id} (${p.name})` : p.id)).join(', ');

    const findPin = (c, spec) => {
        if (spec === undefined || spec === null || spec === '') {
            if (c.pins.length === 1) return c.pins[0];
            throw new Error(`${designatorOf(c)} has ${c.pins.length} pins; name one: ${pinList(c)}.`);
        }
        const key = String(spec);
        const byId = c.pins.find((p) => String(p.id) === key);
        if (byId) return byId;
        const byName = c.pins.filter((p) => String(p.name ?? '').toUpperCase() === key.toUpperCase());
        if (byName.length === 1) return byName[0];
        if (byName.length > 1) throw new Error(`${designatorOf(c)} has several pins named ${key}; use a pin id: ${pinList(c)}.`);
        throw new Error(`${designatorOf(c)} has no pin ${key}. Its pins: ${pinList(c)}.`);
    };

    const pinRef = (c, pin) => `${designatorOf(c)}.${pin.id}`;
    const pinNodeId = (c, pin) => cm.pinNodeIdsByComponent.get(c.id)?.get(pin.id) ?? null;

    // nodeId -> [{ component, pin }] for every placed part's pins
    const pinOwners = () => {
        const owners = new Map();
        for (const c of cm.components) {
            const map = cm.pinNodeIdsByComponent.get(c.id);
            if (!map) continue;
            for (const pin of c.pins) {
                const nodeId = map.get(pin.id);
                if (nodeId == null) continue;
                if (!owners.has(nodeId)) owners.set(nodeId, []);
                owners.get(nodeId).push({ component: c, pin });
            }
        }
        return owners;
    };

    const resolveType = (type) => {
        const lib = library();
        if (lib[type]) return { definitionId: type, definition: lib[type] };
        const key = String(type ?? '').trim().toLowerCase();
        const matches = Object.entries(lib).filter(([id, d]) =>
            id.toLowerCase() === key
            || String(d.name ?? '').toLowerCase() === key
            || String(d.subcircuit?.name ?? '').toLowerCase() === key);
        if (matches.length === 1) return { definitionId: matches[0][0], definition: matches[0][1] };
        if (matches.length > 1) {
            throw new Error(`"${type}" matches several part types: ${matches.map(([id]) => id).join(', ')}. Use one of those ids.`);
        }
        throw new Error(`No part type "${type}". listPartTypes() lists the library.`);
    };

    // A wire endpoint: "R1.2", { part: 'R1', pin: '2' }, a pin from getPart (has ref), { x, y } or [x, y]
    const parseEndpoint = (spec, what) => {
        if (spec && typeof spec === 'object' && !Array.isArray(spec) && typeof spec.ref === 'string') spec = spec.ref;
        let partRef;
        let pinSpec;
        if (typeof spec === 'string') {
            const dot = spec.lastIndexOf('.');
            [partRef, pinSpec] = dot > 0 ? [spec.slice(0, dot), spec.slice(dot + 1)] : [spec, null];
        } else if (spec && typeof spec === 'object' && !Array.isArray(spec) && spec.part != null) {
            [partRef, pinSpec] = [spec.part, spec.pin];
        } else if (Array.isArray(spec) || (spec && typeof spec === 'object')) {
            return { kind: 'point', ...parsePoint(spec, what) };
        } else {
            throw new Error(`${what}: give a pin such as "R1.2" or { part: 'R1', pin: '2' }, or a point { x, y }.`);
        }
        const component = findPart(partRef);
        const pin = findPin(component, pinSpec);
        const nodeId = pinNodeId(component, pin);
        if (nodeId == null || !graph.getNode(nodeId)) throw new Error(`Pin ${pinRef(component, pin)} is not registered with the wiring.`);
        const pos = component.getPinWorldPosition(pin);
        return { kind: 'pin', component, pin, nodeId, ref: pinRef(component, pin), x: pos.x, y: pos.y };
    };

    // ---------------------------------------------------------------- nets

    const generateNetMap = () => app.netlistGenerator.generateWithMetadata([{ type: 'custom', text: 'op' }]);

    // Net name of whatever wire or node sits at a point, or null
    const netAt = (point, netMap) => {
        const node = graph.getNodeAt(point.x, point.y, EPS);
        if (node && netMap.has(node.id)) return netMap.get(node.id);
        const hit = graph.getSegmentAt(point.x, point.y, EPS);
        return hit ? netMap.get(hit.segment.nodeId1) ?? null : null;
    };

    const buildConnectivity = () => {
        const { netMap, probeInfo } = generateNetMap();
        const nets = new Map();
        const entry = (name) => {
            if (!nets.has(name)) nets.set(name, { net: name, pins: [], flags: [], probes: [] });
            return nets.get(name);
        };
        for (const c of cm.components) {
            for (const pin of c.pins) {
                // The netlister writes '0' for a pin it cannot place, so report the same
                const name = netMap.get(pinNodeId(c, pin)) ?? '0';
                const net = entry(name);
                if (isNetFlag(c)) {
                    if (!net.flags.includes(designatorOf(c))) net.flags.push(designatorOf(c));
                } else if (!isGround(c)) {
                    net.pins.push(pinRef(c, pin));
                }
            }
        }
        for (const probe of probeInfo) {
            if (probe.type === 'voltage' && probe.node != null) entry(probe.node).probes.push(probe.label);
        }
        const list = [...nets.values()].sort((a, b) => compareNets(a.net, b.net));
        for (const net of list) {
            if (net.net === '0') net.ground = true;
            if (!net.flags.length) delete net.flags;
            if (!net.probes.length) delete net.probes;
        }
        return { netMap, nets: list };
    };

    // Places where things look joined on screen but are not: a pin, or a wire's end or
    // bend, sitting in the middle of a wire with no junction there
    const findUnjoinedTouches = (netMap) => {
        const owners = pinOwners();
        const segments = graph.getAllSegments().map((s) => ({ s, a: graph.getNode(s.nodeId1), b: graph.getNode(s.nodeId2) }))
            .filter(({ a, b }) => a && b);
        const wired = new Set(segments.flatMap(({ s }) => [s.nodeId1, s.nodeId2]));
        const warnings = [];
        for (const node of graph.getAllNodes()) {
            const pins = owners.get(node.id);
            if (!pins && !wired.has(node.id)) continue;
            for (const { s, a, b } of segments) {
                if (s.nodeId1 === node.id || s.nodeId2 === node.id || !strictlyInside(node, a, b)) continue;
                const what = pins
                    ? `Pin ${pins.map(({ component, pin }) => pinRef(component, pin)).join('/')}`
                    : 'A wire end';
                warnings.push(`${what} at (${node.x}, ${node.y}) sits on a wire of net ${netMap.get(s.nodeId1)} but is not connected to it.`);
            }
        }
        return [...new Set(warnings)];
    };

    // ---------------------------------------------------------------- describing

    const boundsOf = (c) => {
        const turned = c.rotation === 90 || c.rotation === 270;
        const width = turned ? c.height : c.width;
        const height = turned ? c.width : c.height;
        // Symbols turn about their center
        const cx = c.x + c.width / 2;
        const cy = c.y + c.height / 2;
        return { x: cx - width / 2, y: cy - height / 2, width, height };
    };

    const describePart = (c, netMap) => {
        const definition = c.meta?.definition;
        const sub = isSubcircuitDef(definition);
        const out = {
            id: c.id,
            designator: designatorOf(c),
            type: c.meta?.definitionId ?? null,
            name: c.name ?? null,
        };
        if (isNetFlag(c)) out.kind = 'net flag';
        else if (isGround(c)) out.kind = 'ground';
        else if (sub) out.kind = 'subcircuit';
        else out.kind = 'part';
        if (!sub && !isLabel(c)) out.value = c.meta?.valueText ?? definition?.defaultValue ?? null;
        if (sub) {
            out.subcircuit = definition?.subcircuit?.name ?? null;
            out.params = c.meta?.subcircuitArgs ?? null;
        }
        Object.assign(out, { x: c.x, y: c.y, rotation: c.rotation || 0, bounds: boundsOf(c) });
        out.pins = c.pins.map((pin) => {
            const pos = c.getPinWorldPosition(pin);
            return {
                ref: pinRef(c, pin),
                id: pin.id,
                name: pin.name ?? null,
                x: pos.x,
                y: pos.y,
                net: netMap?.get(pinNodeId(c, pin)) ?? null,
            };
        });
        return out;
    };

    // Wire runs: chains of segments between pins, junctions and loose ends, through bends
    const listRuns = () => {
        const adjacency = new Map();
        for (const s of graph.getAllSegments()) {
            if (!graph.getNode(s.nodeId1) || !graph.getNode(s.nodeId2)) continue;
            for (const [a, b] of [[s.nodeId1, s.nodeId2], [s.nodeId2, s.nodeId1]]) {
                if (!adjacency.has(a)) adjacency.set(a, []);
                adjacency.get(a).push({ other: b, segmentId: s.id });
            }
        }
        const owners = pinOwners();
        const isStop = (id) => owners.has(id) || adjacency.get(id).length !== 2;
        const seen = new Set();
        const runs = [];
        for (const s of graph.getAllSegments()) {
            if (seen.has(s.id) || !adjacency.has(s.nodeId1) || !adjacency.has(s.nodeId2)) continue;
            seen.add(s.id);
            const nodes = [s.nodeId1, s.nodeId2];
            const segmentIds = [s.id];
            for (const atEnd of [true, false]) {
                for (;;) {
                    const current = atEnd ? nodes[nodes.length - 1] : nodes[0];
                    if (isStop(current)) break;
                    const next = adjacency.get(current).find((e) => !seen.has(e.segmentId));
                    if (!next) break; // a closed loop of wire
                    seen.add(next.segmentId);
                    if (atEnd) {
                        nodes.push(next.other);
                        segmentIds.push(next.segmentId);
                    } else {
                        nodes.unshift(next.other);
                        segmentIds.unshift(next.segmentId);
                    }
                }
            }
            runs.push({ nodes, segmentIds });
        }
        return { runs, owners, adjacency };
    };

    const describeTerminal = (nodeId, owners, adjacency) => {
        const node = graph.getNode(nodeId);
        const pins = owners.get(nodeId);
        if (pins) {
            const refs = pins.map(({ component, pin }) => pinRef(component, pin));
            return refs.length === 1 ? refs[0] : { pins: refs, x: node.x, y: node.y };
        }
        const degree = adjacency.get(nodeId)?.length ?? 0;
        return { x: node.x, y: node.y, ...(degree >= 3 ? { junction: true } : { end: true }) };
    };

    const describeRun = ({ nodes }, owners, adjacency, netMap) => ({
        from: describeTerminal(nodes[0], owners, adjacency),
        to: describeTerminal(nodes[nodes.length - 1], owners, adjacency),
        points: nodes.map((id) => {
            const node = graph.getNode(id);
            return { x: node.x, y: node.y };
        }),
        net: netMap.get(nodes[0]) ?? null,
    });

    // ---------------------------------------------------------------- editing

    const edit = (description, fn) => {
        app.wireEditor.finishDrawing();
        app.selectionManager.clearSelection();
        app._beginEdit();
        try {
            return fn();
        } finally {
            app._endEdit(description);
            app.viewport.render();
        }
    };

    const checkRotation = (rotation) => {
        const r = ((Number(rotation) % 360) + 360) % 360;
        if (!ROTATIONS.includes(r)) throw new Error(`rotation must be 0, 90, 180 or 270 (got ${rotation}).`);
        return r;
    };

    const checkParams = (definition, params) => {
        if (params == null) return null;
        if (!isSubcircuitDef(definition)) throw new Error('params only apply to subcircuits; use value for other parts.');
        const declared = app.subcircuitManager.parseSubcircuitHeader(definition.subcircuit?.definition ?? '').params;
        const known = new Map(declared.map((p) => [p.name.toLowerCase(), p.name]));
        const out = {};
        for (const [name, value] of Object.entries(params)) {
            const canonical = known.get(name.toLowerCase());
            if (!canonical) {
                throw new Error(`Subcircuit ${definition.subcircuit?.name} has no parameter ${name}. `
                    + `It takes: ${declared.map((p) => `${p.name}=${p.defaultValue}`).join(', ') || 'none'}.`);
            }
            out[canonical] = String(value);
        }
        return Object.keys(out).length ? out : null;
    };

    /**
     * Build, position and add a part. Everything is checked before the circuit changes.
     * extraMeta is merged into the part's meta (dynamic subcircuit flags, overrides).
     */
    const placePart = (definitionId, definition, opts, description, extraMeta = {}) => {
        const sub = isSubcircuitDef(definition);
        const rotation = checkRotation(opts.rotation ?? 0);
        if (rotation && (extraMeta.dynamicSubcircuit || definition.allowRotation === false)) {
            throw new Error('This subcircuit symbol cannot be rotated.');
        }
        if (opts.value != null && (sub || definition.isNetFlag || definition.isGround)) {
            throw new Error(sub ? 'Subcircuits have no value; pass params instead.' : 'Net flags and grounds have no value; a flag\'s name is its designator.');
        }
        const subcircuitArgs = checkParams(definition, opts.params);

        const designatorGiven = opts.designator != null && String(opts.designator).trim() !== '';
        if (definition.isNetFlag && !designatorGiven) {
            throw new Error('A net flag needs a name: pass designator, e.g. { type: "net_flag", designator: "VOUT", ... }.');
        }
        const designatorText = designatorGiven ? String(opts.designator).trim() : null;
        if (designatorText && /\s/.test(designatorText)) throw new Error(`Designator "${designatorText}" contains spaces.`);
        if (designatorText && !definition.isNetFlag && !definition.isGround) {
            const clash = cm.components.find((c) => !isLabel(c) && String(designatorOf(c)).toUpperCase() === designatorText.toUpperCase());
            if (clash) throw new Error(`${designatorText} is already used. Choose another designator or leave it out to get the next free one.`);
        }

        // Position: top-left of the unrotated symbol, or anchor pin at the point
        const component = createComponentFromDefinition({
            instanceId: 'spicepad-api-new',
            definitionId,
            definition,
            position: { x: 0, y: 0 },
            designatorText: designatorText ?? '',
            valueText: null,
        });
        component.rotation = rotation;
        const pointSpec = opts.at ?? opts.position ?? (opts.x !== undefined || opts.y !== undefined ? { x: opts.x, y: opts.y } : null);
        if (!pointSpec) throw new Error('Give a position: x and y (top-left of the symbol), or at: [x, y] with anchor: "<pin>".');
        const target = parsePoint(pointSpec, 'position');
        const snap = opts.snap !== false;
        const warnings = [];
        if (opts.anchor != null) {
            const pin = findPin(component, opts.anchor);
            const point = snap ? { x: snapValue(target.x), y: snapValue(target.y) } : target;
            const offset = component.getPinWorldPosition(pin);
            component.x = point.x - offset.x;
            component.y = point.y - offset.y;
        } else {
            component.x = target.x;
            component.y = target.y;
            if (snap && component.pins.length) {
                // Put the pins on the grid, not the corner: turned symbols with an odd
                // half-size have their pins off the corner's grid
                const first = component.getPinWorldPosition(component.pins[0]);
                component.x += snapValue(first.x) - first.x;
                component.y += snapValue(first.y) - first.y;
            } else if (snap) {
                component.x = snapValue(component.x);
                component.y = snapValue(component.y);
            }
        }
        if (!samePoint(component, target) && opts.anchor == null) {
            warnings.push(`Moved to (${component.x}, ${component.y}) to put its pins on the grid.`);
        }

        // Things worth knowing before it lands (flags and grounds sit on pins, so overlap freely)
        const box = boundsOf(component);
        const labelling = definition.isNetFlag || definition.isGround;
        for (const other of labelling ? [] : cm.components.filter((c) => !isLabel(c))) {
            const ob = boundsOf(other);
            const overlapW = Math.min(box.x + box.width, ob.x + ob.width) - Math.max(box.x, ob.x);
            const overlapH = Math.min(box.y + box.height, ob.y + ob.height) - Math.max(box.y, ob.y);
            if (overlapW > EPS && overlapH > EPS) warnings.push(`Overlaps ${designatorOf(other)}.`);
        }
        if (component.pins.length > 1) {
            for (const pin of component.pins) {
                const pos = component.getPinWorldPosition(pin);
                if (graph.getNodeAt(pos.x, pos.y, EPS)) continue;
                const hit = graph.getSegmentAt(pos.x, pos.y, EPS);
                if (hit) warnings.push(`Pin ${pin.id} lands in the middle of a wire and is not connected to it (as in the editor, only one-pin symbols join a wire they are dropped on).`);
            }
        }

        // Commit
        let instanceId;
        do {
            instanceId = `${definitionId}-${app._componentCounter++}`;
        } while (cm.components.some((c) => c.id === instanceId));
        component.id = instanceId;
        component.meta.designatorText = designatorText ?? app._nextDesignator(
            definition.designator || (sub ? { prefix: 'X', autoIncrement: true } : null)
        );
        if (!sub && !definition.isNetFlag && !definition.isGround) {
            component.meta.valueText = opts.value != null ? String(opts.value) : definition.defaultValue ?? null;
        }
        if (subcircuitArgs) component.meta.subcircuitArgs = subcircuitArgs;
        Object.assign(component.meta, extraMeta);

        edit(description, () => cm.addComponent(component));
        const out = describePart(component, generateNetMap().netMap);
        if (warnings.length) out.warnings = warnings;
        return out;
    };

    // Remove the segments lying along a-b, splitting any that run past its ends
    const removeStraight = (a, b) => {
        if (!isHorizontal(a, b) && !isVertical(a, b)) {
            throw new Error(`Wire points (${a.x}, ${a.y}) and (${b.x}, ${b.y}) are not on one horizontal or vertical line.`);
        }
        const collinear = (s) => {
            const n1 = graph.getNode(s.nodeId1);
            const n2 = graph.getNode(s.nodeId2);
            return n1 && n2 && (isHorizontal(a, b) ? isHorizontal(n1, n2) : isVertical(n1, n2)) && onSegment(n1, a, b) !== onSegment(n2, a, b)
                ? { n1, n2 } : null;
        };
        for (const end of [a, b]) {
            for (const s of graph.getAllSegments()) {
                const ends = collinear(s);
                if (ends && strictlyInside(end, ends.n1, ends.n2)) graph.splitSegment(s.id, end.x, end.y);
            }
        }
        let removed = 0;
        for (const s of graph.getAllSegments()) {
            const n1 = graph.getNode(s.nodeId1);
            const n2 = graph.getNode(s.nodeId2);
            if (n1 && n2 && onSegment(n1, a, b) && onSegment(n2, a, b)) {
                graph.removeSegment(s.nodeId1, s.nodeId2);
                removed++;
            }
        }
        return removed;
    };

    // ---------------------------------------------------------------- public

    return {
        listPartTypes({ search } = {}) {
            const key = search ? String(search).toLowerCase() : null;
            return Object.entries(library())
                .filter(([id]) => id !== SUBCIRCUIT_PLACEHOLDER)
                .map(([id, d]) => ({
                    type: id,
                    name: d.name ?? id,
                    kind: d.isNetFlag ? 'net flag' : d.isGround ? 'ground' : isSubcircuitDef(d) ? 'subcircuit' : 'part',
                    prefix: d.designator?.prefix ?? null,
                    defaultValue: d.defaultValue ?? null,
                    size: d.size ?? null,
                    pins: (d.pins ?? []).map((p) => ({ id: p.id, name: p.name ?? null, x: p.position?.x, y: p.position?.y })),
                    ...(d.subcircuit?.name ? { subcircuit: d.subcircuit.name } : {}),
                }))
                .filter((t) => !key || [t.type, t.name, t.subcircuit].some((s) => String(s ?? '').toLowerCase().includes(key)))
                .sort((a, b) => a.type.localeCompare(b.type));
        },

        getPart(ref) {
            return describePart(findPart(ref), generateNetMap().netMap);
        },

        addPart(opts = {}) {
            if (opts.type == null) throw new Error('addPart needs a type; listPartTypes() lists them.');
            const { definitionId, definition } = resolveType(opts.type);
            if (definition.dynamicSubcircuit) {
                throw new Error('Use addSubcircuit({ definition: ".subckt ..." }) to place a subcircuit from its text.');
            }
            return placePart(definitionId, definition, opts, 'Add part');
        },

        listSubcircuits() {
            const out = [];
            const byKey = new Map();
            const add = (key, item) => {
                if (byKey.has(key)) return byKey.get(key);
                byKey.set(key, item);
                out.push(item);
                return item;
            };
            const describe = (d) => ({
                pins: (d.pins ?? []).map((p) => ({ id: p.id, name: p.name ?? null })),
                params: app.subcircuitManager.parseSubcircuitHeader(d.subcircuit?.definition ?? '').params,
            });
            for (const [id, d] of Object.entries(library())) {
                if (!isSubcircuitDef(d) || d.dynamicSubcircuit || !d.subcircuit?.name) continue;
                add(`lib:${d.subcircuit.name.toLowerCase()}`, { name: d.subcircuit.name, source: 'library', type: id, ...describe(d), usedBy: [] });
            }
            for (const c of cm.components) {
                const d = c.meta?.definition;
                if (!isSubcircuitDef(d) || !d.subcircuit?.name) continue;
                const name = d.subcircuit.name;
                const item = byKey.get(`lib:${name.toLowerCase()}`)
                    ?? add(`circuit:${name.toLowerCase()}`, { name, source: 'circuit', ...describe(d), usedBy: [] });
                item.usedBy.push(designatorOf(c));
            }
            return out;
        },

        addSubcircuit(opts = {}) {
            const sm = app.subcircuitManager;
            if (opts.definition) {
                const parsed = sm.parseUserSubcircuitInput(opts.definition);
                const unique = sm.ensureUniqueSubcircuitName(parsed.name, parsed.definitionText);
                const built = sm.buildDynamicSubcircuitDefinition(
                    { name: unique.name, pins: parsed.pins, definitionText: unique.definitionText },
                    gridSize()
                );
                const out = placePart(built.definitionId, built.definition, opts, 'Add subcircuit',
                    { dynamicSubcircuit: true, allowRotation: false });
                if (unique.name !== parsed.name) {
                    (out.warnings ??= []).push(`A different subcircuit is already named ${parsed.name}; this one was renamed ${unique.name}.`);
                }
                return out;
            }
            const name = String(opts.name ?? '').trim();
            if (!name) throw new Error('addSubcircuit needs name (a saved subcircuit; see listSubcircuits()) or definition (.subckt text).');
            const lower = name.toLowerCase();
            const fromLibrary = Object.entries(library()).find(([, d]) =>
                isSubcircuitDef(d) && !d.dynamicSubcircuit && d.subcircuit?.name?.toLowerCase() === lower);
            if (fromLibrary) return placePart(fromLibrary[0], fromLibrary[1], opts, 'Add subcircuit');
            const instance = cm.components.find((c) =>
                isSubcircuitDef(c.meta?.definition) && c.meta.definition.subcircuit?.name?.toLowerCase() === lower);
            if (instance) {
                const extra = {};
                if (instance.meta.dynamicSubcircuit) Object.assign(extra, { dynamicSubcircuit: true, allowRotation: instance.meta.allowRotation ?? false });
                if (instance.meta.customSubcircuitDefinition) extra.customSubcircuitDefinition = instance.meta.customSubcircuitDefinition;
                return placePart(instance.meta.definitionId, clone(instance.meta.definition), opts, 'Add subcircuit', extra);
            }
            throw new Error(`No saved subcircuit named ${name}. listSubcircuits() shows the library's and the circuit's.`);
        },

        deletePart(ref, { keepWires = false } = {}) {
            const c = findPart(ref);
            const before = describePart(c, generateNetMap().netMap);
            const pinMap = cm.pinNodeIdsByComponent.get(c.id);
            const owners = pinOwners();
            edit('Delete part', () => {
                if (pinMap) {
                    for (const [pinId, nodeId] of [...pinMap]) {
                        // A node shared with another part's pin (e.g. a flag dropped on a pin) must
                        // stay, or that part is cut off; keepWires leaves every pin's wiring in place
                        const shared = owners.get(nodeId)?.find(({ component }) => component !== c);
                        if (!keepWires && !shared) continue;
                        pinMap.delete(pinId);
                        const node = graph.getNode(nodeId);
                        if (node && shared) Object.assign(node, { componentId: shared.component.id, pinId: shared.pin.id });
                    }
                }
                cm.removeComponent(c.id);
                graph.cleanup();
            });
            return { deleted: before.designator, id: before.id, pins: before.pins.map(({ ref, net }) => ({ ref, net })) };
        },

        /**
         * Draw a wire. from/to: a pin ("R1.2", { part, pin }) or a point ({ x, y } / [x, y]).
         * via: points to pass through; route: 'auto' | 'hv' | 'vh' for the corners between them.
         */
        addWire(opts = {}) {
            const { route = 'auto', snap = true } = opts;
            if (!['auto', 'hv', 'vh'].includes(route)) throw new Error(`route must be 'auto', 'hv' or 'vh' (got ${route}).`);
            const warnings = [];
            const snapPoint = (p, what) => {
                if (!snap) return p;
                const q = { x: snapValue(p.x), y: snapValue(p.y) };
                if (!samePoint(p, q)) warnings.push(`${what} (${p.x}, ${p.y}) moved to the grid at (${q.x}, ${q.y}).`);
                return q;
            };
            const start = parseEndpoint(opts.from, 'from');
            const end = parseEndpoint(opts.to, 'to');
            if (start.kind === 'point') Object.assign(start, snapPoint(start, 'from'));
            if (end.kind === 'point') Object.assign(end, snapPoint(end, 'to'));
            const via = (opts.via ?? []).map((p, i) => snapPoint(parsePoint(p, `via[${i}]`), `via[${i}]`));

            // Route: corners between consecutive points, dropping repeats and straight-through points
            const points = [];
            for (const p of [start, ...via, end].map(({ x, y }) => ({ x, y }))) {
                const last = points[points.length - 1];
                if (last) {
                    const corner = routeCorner(last, p, route);
                    if (corner) points.push(corner);
                }
                points.push(p);
            }
            const path = points.filter((p, i) => i === 0 || !samePoint(p, points[i - 1]))
                .filter((p, i, list) => {
                    if (i === 0 || i === list.length - 1) return true;
                    const [prev, next] = [list[i - 1], list[i + 1]];
                    return !((same(prev.x, p.x) && same(p.x, next.x)) || (same(prev.y, p.y) && same(p.y, next.y)));
                });
            if (path.length < 2) throw new Error('The wire starts and ends at the same point.');

            // Look at what the new segments pass over, before anything changes
            const owners = pinOwners();
            const existing = graph.getAllSegments().map((s) => [graph.getNode(s.nodeId1), graph.getNode(s.nodeId2)])
                .filter(([a, b]) => a && b);
            const candidates = [...path]; // places a junction may form; checked once the wire is in
            const crossings = [];
            for (let i = 0; i < path.length - 1; i++) {
                const [a, b] = [path[i], path[i + 1]];
                for (const node of graph.getAllNodes()) {
                    if (!strictlyInside(node, a, b)) continue;
                    const pins = owners.get(node.id);
                    if (pins) {
                        const refs = pins.map(({ component, pin }) => pinRef(component, pin)).join('/');
                        warnings.push(`Passes over pin ${refs} at (${node.x}, ${node.y}) without connecting to it; end the wire there to connect.`);
                    } else {
                        candidates.push(node); // a wire ending on this one: cleanup joins it
                    }
                }
                for (const [c, d] of existing) {
                    const p = crossingPoint(a, b, c, d);
                    if (p && !graph.getNodeAt(p.x, p.y, EPS)) crossings.push(p);
                    if (overlaps(a, b, c, d)) warnings.push(`Runs along an existing wire from (${c.x}, ${c.y}) to (${d.x}, ${d.y}), merging with it.`);
                }
            }

            edit('Add wire', () => {
                const ids = path.map((p, i) => {
                    if (i === 0 && start.kind === 'pin') return start.nodeId;
                    if (i === path.length - 1 && end.kind === 'pin') return end.nodeId;
                    // An existing node, a wire this point lands on mid-way (split: a T junction), or a new node
                    const node = graph.getNodeAt(p.x, p.y, EPS);
                    if (node) return node.id;
                    const hit = graph.getSegmentAt(p.x, p.y, EPS);
                    return hit ? graph.splitSegment(hit.segment.id, p.x, p.y) : graph.addNode(p.x, p.y);
                });
                for (let i = 0; i < ids.length - 1; i++) graph.addSegment(ids[i], ids[i + 1]);
                graph.cleanup();
            });

            // Junctions: wire nodes on this wire's path where three or more wires now meet
            const livePins = pinOwners();
            const junctions = [];
            for (const p of candidates) {
                const node = graph.getNodeAt(p.x, p.y, EPS);
                if (!node || livePins.has(node.id) || graph.getConnectionCount(node.id) < 3) continue;
                if (!junctions.some((q) => samePoint(q, node))) junctions.push({ x: node.x, y: node.y });
            }

            const { netMap, nets } = buildConnectivity();
            const netName = netAt(start, netMap);
            // A wire touching no pins still has a net, just an empty one
            const net = nets.find((n) => n.net === netName) ?? (netName ? { net: netName, pins: [] } : null);
            const out = {
                from: start.kind === 'pin' ? start.ref : { x: start.x, y: start.y },
                to: end.kind === 'pin' ? end.ref : { x: end.x, y: end.y },
                points: path,
                net,
                junctions,
            };
            if (crossings.length) out.crossings = crossings; // wires crossing without a junction stay apart
            if (warnings.length) out.warnings = [...new Set(warnings)];
            return out;
        },

        listWires() {
            const { runs, owners, adjacency } = listRuns();
            const { netMap } = generateNetMap();
            return runs.map((run) => describeRun(run, owners, adjacency, netMap));
        },

        /**
         * Delete a wire: a point on it ({ x, y } / [x, y]), its two ends ({ from, to } as pins
         * or points), or a wire object from addWire/listWires (its points are removed).
         * A wire runs between pins, junctions and loose ends.
         */
        deleteWire(target) {
            let polyline;
            if (target && typeof target === 'object' && Array.isArray(target.points)) {
                polyline = target.points.map((p, i) => parsePoint(p, `points[${i}]`));
            } else {
                const { runs } = listRuns();
                const pointOf = (id) => {
                    const node = graph.getNode(id);
                    return { x: node.x, y: node.y };
                };
                let run;
                if (target && typeof target === 'object' && !Array.isArray(target) && ('from' in target || 'to' in target)) {
                    const a = parseEndpoint(target.from, 'from');
                    const b = parseEndpoint(target.to, 'to');
                    const matches = (id, e) => (e.kind === 'pin' ? id === e.nodeId : samePoint(pointOf(id), e));
                    const found = runs.filter(({ nodes }) => {
                        const [first, last] = [nodes[0], nodes[nodes.length - 1]];
                        return (matches(first, a) && matches(last, b)) || (matches(first, b) && matches(last, a));
                    });
                    if (found.length > 1) throw new Error('Several wires join those two ends; pass a point on the one to delete.');
                    run = found[0];
                    if (!run) {
                        throw new Error('No single wire runs between those two ends (a wire stops at every pin and junction). '
                            + 'listWires() shows the wires; or pass a point on the wire.');
                    }
                } else {
                    const p = parsePoint(target, 'deleteWire');
                    const hit = graph.getSegmentAt(p.x, p.y, 1);
                    if (!hit) throw new Error(`No wire at (${p.x}, ${p.y}).`);
                    run = runs.find(({ segmentIds }) => segmentIds.includes(hit.segment.id));
                }
                polyline = run.nodes.map(pointOf);
            }

            let removed = 0;
            edit('Delete wire', () => {
                for (let i = 0; i < polyline.length - 1; i++) removed += removeStraight(polyline[i], polyline[i + 1]);
                graph.cleanup();
            });
            if (!removed) throw new Error('No wire lies along those points (it may already be gone).');
            return { removed: polyline };
        },

        getConnectivity() {
            const { netMap, nets } = buildConnectivity();
            const unconnectedPins = nets
                .filter((n) => n.net !== '0' && n.pins.length === 1)
                .map((n) => n.pins[0]);
            const out = { nets, unconnectedPins };
            const warnings = findUnjoinedTouches(netMap);
            if (warnings.length) out.warnings = warnings;
            return out;
        },

        newCircuit({ keepSimulation = true } = {}) {
            const simulation = app.persistence.getSimDirectives();
            edit('New circuit', () => {
                const counters = app.persistence.deserialize({
                    components: [],
                    wires: { nodes: [], segments: [] },
                    ...(keepSimulation ? { simulation } : {}),
                });
                app._componentCounter = counters.componentCounter;
                app._designatorCounters = counters.designatorCounters;
            });
            return { components: 0, simulation: app.persistence.getSimDirectives() };
        },
    };
}
