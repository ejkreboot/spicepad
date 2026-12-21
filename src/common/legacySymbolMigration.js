/**
 * Brings data saved from older versions of the built-in symbols up to date.
 *
 * Placed parts keep their own copy of pins, SVG and models, and the symbol library is
 * seeded into IndexedDB only once, so fixing the defaults alone reaches neither saved
 * circuits nor existing libraries. These helpers repair both when they are loaded:
 *
 * - Capacitor, AC/DC sources and NPN had pins slightly off the 10-unit grid.
 * - The PNP carried NPN models (2N3904, 2N2222), and its pins were named against the
 *   drawing (the arrowed bottom lead was "C") and listed B, E, C, which is the order the
 *   netlist writes them in, where SPICE expects C, B, E.
 *
 * Each fix matches the exact old data, so a symbol the user edited is left alone.
 */

import { DEFAULT_COMPONENT_LIBRARY } from './defaultComponents.js';

export const PIN_GRID = 10;
const SNAP_TOLERANCE = 1.5;
const EPSILON = 0.001;

/**
 * Definition ids whose pins were off grid, with the SVG lead fixes that go with them
 * (the lead end must meet the moved pin).
 */
const LEGACY_SYMBOL_FIXES = {
	capacitor: [['d="M 37 30 L 49 30"', 'd="M 37 30 L 50 30"']],
	ac_voltage: [['d="M 41 30 L 49 30"', 'd="M 41 30 L 50 30"']],
	'dc-voltage': [
		['d="M 49 30 L 42 30"', 'd="M 50 30 L 42 30"'],
		['d="M 19 30 L 11 30"', 'd="M 19 30 L 10 30"']
	],
	'NPN transistor_copy': []
};

export const PNP_DEFINITION_ID = 'PNP transistor';
/** Old PNP pins by name. The drawing puts the emitter arrow on the bottom lead. */
const LEGACY_PNP_PINS = { B: { x: 0, y: 20 }, E: { x: 30, y: 0 }, C: { x: 30, y: 40 } };
/** The NPN models the PNP used to list, and the PNP part that replaces each */
const LEGACY_PNP_MODEL_REPLACEMENTS = { '2N3904': '2N3906', '2N2222': '2N2907A' };

export function isLegacyOffGridSymbol(definitionId) {
	return Object.prototype.hasOwnProperty.call(LEGACY_SYMBOL_FIXES, definitionId);
}

/** Snap a coordinate to the grid when it is within the tolerance of a grid line */
function snapCoordinate(value) {
	if (!Number.isFinite(value)) return value;
	const snapped = Math.round(value / PIN_GRID) * PIN_GRID;
	if (Math.abs(snapped - value) <= SNAP_TOLERANCE) return snapped + 0; // avoid -0
	return value;
}

/** @returns {{x: number, y: number} | null} the snapped point, or null if it needs no change */
function snapPoint(point) {
	if (!point) return null;
	const x = snapCoordinate(point.x);
	const y = snapCoordinate(point.y);
	if (x === point.x && y === point.y) return null;
	return { x, y };
}

function patchSvg(definitionId, svg) {
	if (typeof svg !== 'string') return svg;
	let result = svg;
	for (const [from, to] of LEGACY_SYMBOL_FIXES[definitionId] ?? []) {
		result = result.split(from).join(to);
	}
	return result;
}

/**
 * Rename and reorder old PNP pins to match the drawing, in SPICE order: C (top), B, E
 * (bottom, arrowed). Positions stay, so wiring is untouched.
 * @param {Array} pins
 * @param {'position' | 'offset'} key - where the pin keeps its point (definition or placed part)
 * @returns {{pins: Array, idMap: Map<string, string>} | null} null when the pins are not the old layout
 */
function fixLegacyPnpPins(pins, key) {
	if (!Array.isArray(pins) || pins.length !== 3) return null;
	const byName = {};
	for (const [name, point] of Object.entries(LEGACY_PNP_PINS)) {
		const pin = pins.find(p => p?.name === name && p[key]?.x === point.x && p[key]?.y === point.y);
		if (!pin) return null;
		byName[name] = pin;
	}
	const fixed = [
		{ ...byName.E, id: '1', name: 'C' },
		{ ...byName.B, id: '2', name: 'B' },
		{ ...byName.C, id: '3', name: 'E' }
	];
	const idMap = new Map([
		[String(byName.E.id), '1'],
		[String(byName.B.id), '2'],
		[String(byName.C.id), '3']
	]);
	return { pins: fixed, idMap };
}

const isLegacyPnpModel = (entry) =>
	Object.prototype.hasOwnProperty.call(LEGACY_PNP_MODEL_REPLACEMENTS, entry?.name) &&
	/^\s*\.model\s+\S+\s+NPN\s*\(/i.test(entry?.model ?? '');

/** @returns {Array | null} the models with the old NPN entries swapped for PNP ones, or null if none */
function fixLegacyPnpModels(models) {
	if (!Array.isArray(models) || !models.some(isLegacyPnpModel)) return null;
	const defaults = DEFAULT_COMPONENT_LIBRARY[PNP_DEFINITION_ID]?.models ?? [];
	return models.map(entry => {
		if (!isLegacyPnpModel(entry)) return entry;
		const replacement = defaults.find(m => m.name === LEGACY_PNP_MODEL_REPLACEMENTS[entry.name]);
		return replacement ? { ...replacement } : entry;
	});
}

/**
 * Return a fixed copy of a library definition, or null when it needs no change.
 * @param {string} definitionId
 * @param {Object} definition
 */
export function migrateSymbolDefinition(definitionId, definition) {
	if (!definition || typeof definition !== 'object') return null;
	let result = definition;

	if (isLegacyOffGridSymbol(definitionId)) {
		let changed = false;
		const pins = (result.pins ?? []).map(pin => {
			const snapped = snapPoint(pin?.position);
			if (!snapped) return pin;
			changed = true;
			return { ...pin, position: snapped };
		});
		const svg = patchSvg(definitionId, result.svg);
		if (changed || svg !== result.svg) result = { ...result, pins, svg };
	}

	if (definitionId === PNP_DEFINITION_ID) {
		const pinFix = fixLegacyPnpPins(result.pins, 'position');
		if (pinFix) result = { ...result, pins: pinFix.pins };
		const models = fixLegacyPnpModels(result.models);
		if (models) result = { ...result, models };
	}

	return result === definition ? null : result;
}

/**
 * Fix every outdated built-in definition in a library map in place.
 * @param {Record<string, Object>} library
 * @returns {string[]} ids that changed
 */
export function migrateLibrary(library) {
	const changed = [];
	for (const id of Object.keys(library || {})) {
		const fixed = migrateSymbolDefinition(id, library[id]);
		if (fixed) {
			library[id] = fixed;
			changed.push(id);
		}
	}
	return changed;
}

/** Whether a placed PNP still has the old pins or models */
function needsPnpFix(comp) {
	if (comp?.meta?.definitionId !== PNP_DEFINITION_ID) return false;
	return Boolean(fixLegacyPnpPins(comp.pins, 'offset') || fixLegacyPnpModels(comp.meta.definition?.models));
}

/** Fix a placed PNP in place (data is already a private copy) */
function fixPlacedPnp(comp, wires) {
	const pinFix = fixLegacyPnpPins(comp.pins, 'offset');
	if (pinFix) {
		comp.pins = pinFix.pins;
		// Pin nodes are re-registered by position on load; keep their labels in step anyway
		for (const node of wires?.nodes ?? []) {
			if (node.isComponentPin && node.componentId === comp.id && pinFix.idMap.has(String(node.pinId))) {
				node.pinId = pinFix.idMap.get(String(node.pinId));
			}
		}
	}
	const oldModels = comp.meta.definition?.models;
	if (comp.meta.definition) {
		comp.meta.definition = migrateSymbolDefinition(PNP_DEFINITION_ID, comp.meta.definition) ?? comp.meta.definition;
	}
	const selected = comp.meta.selectedModelName;
	const replacement = LEGACY_PNP_MODEL_REPLACEMENTS[selected];
	if (replacement && (oldModels ?? []).some(m => m.name === selected && isLegacyPnpModel(m))) {
		comp.meta.selectedModelName = replacement;
	}
}

/** Same math as Component.getPinWorldPosition: rotate clockwise about the body center */
function pinWorldPosition(comp, offset) {
	const cx = comp.width / 2;
	const cy = comp.height / 2;
	let dx = offset.x - cx;
	let dy = offset.y - cy;
	switch (comp.rotation || 0) {
		case 90: [dx, dy] = [-dy, dx]; break;
		case 180: [dx, dy] = [-dx, -dy]; break;
		case 270: [dx, dy] = [dy, -dx]; break;
		default: break;
	}
	return { x: comp.x + cx + dx, y: comp.y + cy + dy };
}

// Shifts by fractional amounts leave float noise (100.00000000000001); clear it
const clean = (value) => Math.round(value * 1e6) / 1e6;
const samePoint = (a, b) => Math.abs(a.x - b.x) <= EPSILON && Math.abs(a.y - b.y) <= EPSILON;
const makeSegment = (a, b) => ({ id: `${Math.min(a, b)}-${Math.max(a, b)}`, nodeId1: Math.min(a, b), nodeId2: Math.max(a, b) });

/**
 * Plan moving the wire node at a pin by (dx, dy) while keeping every segment orthogonal:
 * a horizontal segment drags its far node by dy, a vertical one by dx, and so on along the
 * run until the shift dies out. A run that reaches another pin which is itself due to move
 * by a matching shift takes that pin along. Returns null when the run would move a pin that
 * stays put, pull a node two ways, or drop a node onto another one.
 * @param {(point: {x: number, y: number}) => ({dx: number, dy: number} | null | undefined)} pinShiftAt
 *   undefined: no pin there; null: a pin that cannot move; else that pin's pending shift
 */
function planWireShift(wires, startId, dx, dy, pinShiftAt) {
	const nodesById = new Map(wires.nodes.map(n => [n.id, n]));
	const adjacency = new Map();
	for (const seg of wires.segments) {
		if (!adjacency.has(seg.nodeId1)) adjacency.set(seg.nodeId1, new Set());
		if (!adjacency.has(seg.nodeId2)) adjacency.set(seg.nodeId2, new Set());
		adjacency.get(seg.nodeId1).add(seg.nodeId2);
		adjacency.get(seg.nodeId2).add(seg.nodeId1);
	}

	const plan = new Map([[startId, { dx, dy }]]);
	const queue = [startId];
	while (queue.length) {
		const id = queue.shift();
		const node = nodesById.get(id);
		const move = plan.get(id);
		for (const otherId of adjacency.get(id) ?? []) {
			const other = nodesById.get(otherId);
			if (!other) continue;
			const horizontal = Math.abs(node.y - other.y) <= EPSILON;
			const vertical = Math.abs(node.x - other.x) <= EPSILON;
			const need = {
				dx: vertical ? move.dx : null,
				dy: horizontal ? move.dy : null
			};
			const fits = (shift) =>
				(need.dx === null || Math.abs(shift.dx - need.dx) <= EPSILON) &&
				(need.dy === null || Math.abs(shift.dy - need.dy) <= EPSILON);

			const planned = plan.get(otherId);
			if (planned) {
				if (!fits(planned)) return null;
				continue;
			}
			const pinShift = pinShiftAt(other);
			let shift;
			if (pinShift === undefined) {
				shift = { dx: need.dx ?? 0, dy: need.dy ?? 0 };
				if (shift.dx === 0 && shift.dy === 0) continue;
			} else if (pinShift === null) {
				if (fits({ dx: 0, dy: 0 })) continue;
				return null;
			} else {
				if (!fits(pinShift)) return null;
				shift = pinShift;
			}
			plan.set(otherId, shift);
			queue.push(otherId);
		}
	}
	// Moved nodes must not land on a node that stays put
	for (const [id, move] of plan) {
		const node = nodesById.get(id);
		const target = { x: node.x + move.dx, y: node.y + move.dy };
		for (const other of wires.nodes) {
			if (!plan.has(other.id) && samePoint(other, target)) return null;
		}
	}
	return plan;
}

/**
 * Bring parts placed from older built-in symbols up to date in serialized circuit data:
 * snap off-grid pins (carrying the wires on them along, so connectivity is unchanged) and
 * fix the PNP's pins and models.
 * @param {Object} data - CircuitPersistence.serialize() output
 * @returns {Object} the same object when nothing changed, otherwise a fixed copy
 */
export function migrateLegacyCircuit(data) {
	const components = data?.components;
	if (!Array.isArray(components)) return data;
	const needsWork = components.some(comp =>
		(isLegacyOffGridSymbol(comp?.meta?.definitionId) &&
			((comp.pins ?? []).some(pin => snapPoint(pin?.offset)) ||
				patchSvg(comp.meta.definitionId, comp.meta.svg) !== comp.meta.svg)) ||
		needsPnpFix(comp));
	if (!needsWork) return data;

	const result = JSON.parse(JSON.stringify(data));
	const wires = result.wires && Array.isArray(result.wires.nodes) && Array.isArray(result.wires.segments)
		? result.wires
		: null;
	const probes = Array.isArray(result.probes) ? result.probes : [];
	let nextNodeId = wires ? wires.nodes.reduce((max, n) => Math.max(max, n.id), 0) + 1 : 1;

	// Every pin, with where it is now and where it has to go
	const pins = [];
	for (const comp of result.components) {
		const legacy = isLegacyOffGridSymbol(comp?.meta?.definitionId);
		for (const pin of comp.pins ?? []) {
			if (!pin?.offset) continue;
			const snapped = legacy ? snapPoint(pin.offset) : null;
			const from = pinWorldPosition(comp, pin.offset);
			const to = snapped ? pinWorldPosition(comp, snapped) : from;
			pins.push({ comp, pin, snapped, from, to, done: !snapped });
		}
	}

	for (const entry of pins) {
		if (entry.done) continue;
		const { comp, pin, from, to } = entry;
		pin.offset = entry.snapped;
		entry.done = true;
		if (!wires) continue;

		// Taken along by an earlier wire shift
		const pinNode = wires.nodes.find(n => samePoint(n, from));
		if (!pinNode) continue;

		const dx = to.x - from.x;
		const dy = to.y - from.y;
		const sharedWithOtherPin = pins.some(other => other !== entry && samePoint(other.done ? other.to : other.from, from));
		const pending = [];
		const pinShiftAt = (point) => {
			let found;
			for (const other of pins) {
				if (other === entry) continue;
				if (other.done) {
					if (samePoint(other.to, point)) return null;
				} else if (samePoint(other.from, point)) {
					// Two pins on one node must agree on the shift
					const shift = { dx: other.to.x - other.from.x, dy: other.to.y - other.from.y };
					if (found && (found.dx !== shift.dx || found.dy !== shift.dy)) return null;
					found = shift;
					pending.push(other);
				}
			}
			return found;
		};
		const plan = sharedWithOtherPin ? null : planWireShift(wires, pinNode.id, dx, dy, pinShiftAt);

		if (plan) {
			const movedNodes = wires.nodes.filter(node => plan.has(node.id));
			// Pins the run took along are now in place
			for (const other of pending) {
				if (movedNodes.some(n => samePoint(n, other.from))) {
					other.pin.offset = other.snapped;
					other.done = true;
				}
			}
			// Probe tips sitting on a moved node go with it
			for (const probe of probes) {
				const node = movedNodes.find(n => samePoint(probe, n));
				if (!node) continue;
				const move = plan.get(node.id);
				probe.x = clean(probe.x + move.dx);
				probe.y = clean(probe.y + move.dy);
			}
			for (const node of movedNodes) {
				const move = plan.get(node.id);
				node.x = clean(node.x + move.dx);
				node.y = clean(node.y + move.dy);
			}
			continue;
		}

		// Could not slide the wire: leave it and add a short orthogonal jog to the pin
		if (!sharedWithOtherPin && pinNode.isComponentPin) {
			delete pinNode.isComponentPin;
			delete pinNode.componentId;
			delete pinNode.pinId;
		}
		const newPin = { id: nextNodeId++, x: to.x, y: to.y, isComponentPin: true, componentId: comp.id, pinId: pin.id };
		wires.nodes.push(newPin);
		let last = pinNode;
		if (dx !== 0 && dy !== 0) {
			const corner = { id: nextNodeId++, x: to.x, y: from.y, isBend: true };
			wires.nodes.push(corner);
			wires.segments.push(makeSegment(last.id, corner.id));
			last = corner;
		}
		wires.segments.push(makeSegment(last.id, newPin.id));
	}

	for (const comp of result.components) {
		if (needsPnpFix(comp)) fixPlacedPnp(comp, wires);
	}

	for (const comp of result.components) {
		const definitionId = comp?.meta?.definitionId;
		if (!isLegacyOffGridSymbol(definitionId)) continue;
		comp.meta.svg = patchSvg(definitionId, comp.meta.svg);
		if (comp.meta.definition) {
			comp.meta.definition = migrateSymbolDefinition(definitionId, comp.meta.definition) ?? comp.meta.definition;
		}
	}

	return result;
}
