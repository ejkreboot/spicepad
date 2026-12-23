/**
 * chips - Which symbols share one package: a dual op-amp is drawn in SpicePad as two
 * amplifiers, each with its own supply pins, but bought and placed as one chip.
 *
 * Symbols share a chip only if the pins the package has once (the supplies) are on the
 * same nets. They are taken in the order of their designators, unless the user moved
 * them: comp.meta.part.slot is then the symbol's place, counting through the chips' units.
 */

import { assignedPart } from './partMatching.js';
import { isDrawing, unitPads } from './partFootprints.js';
import { classify, netFlagName, normalizeRotation, num, pinWorldPosition } from '../KicadExporter.js';

const naturally = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const designatorOf = (comp) => String(comp.meta?.designatorText || comp.name || comp.id || '');

/**
 * @param {{ components: Object[], wires?: { nodes: Object[], segments: Object[] } }} circuit
 * @returns {{ chips: Object[], seats: Map<string, { chip: Object, unit: number, pads: string[] }> }}
 *   chip: { name, lcsc, family, units: Array<Object|null>, pads: string[][], supplies }
 *   units: the component in each unit, null for a spare one; seats: by component id
 */
export function planChips({ components = [], wires } = {}) {
    const families = new Map();
    let netOf = null;
    for (const comp of components) {
        const part = assignedPart(comp);
        const pads = part && isDrawing(part.drawing) ? unitPads(comp, part) : null;
        if (!pads) continue;
        netOf ??= pinNets({ components, wires });
        // Only symbols that look the same can be sections of one symbol in EasyEDA
        const family = JSON.stringify([part.lcsc, part.forKey, comp.width, comp.height,
            comp.pins.map(p => [p.name, p.offset?.x, p.offset?.y]), pads]);
        const supplies = comp.pins.map((_, i) => i)
            .filter(i => pads.every(unit => unit[i] === pads[0][i]))
            .map(i => netOf(comp, i)).join('|');
        if (!families.has(family)) families.set(family, []);
        families.get(family).push({ comp, part, pads, supplies });
    }

    const seated = new Set([...families.values()].flat().map(m => m.comp));
    const taken = new Set(components.filter(c => !seated.has(c)).map(c => designatorOf(c).toUpperCase()));
    let count = 0;
    const nextName = () => {
        do count += 1; while (taken.has(`U${count}`));
        return `U${count}`;
    };

    const chips = [];
    const seats = new Map();
    const inOrder = [...families].map(([family, members]) => [family,
        members.sort((a, b) => naturally(designatorOf(a.comp), designatorOf(b.comp)))])
        .sort(([, a], [, b]) => naturally(designatorOf(a[0].comp), designatorOf(b[0].comp)));
    for (const [family, members] of inOrder) {
        const size = members[0].pads.length;
        const rows = [];
        const sit = (member, row, unit) => {
            rows[row] ??= { supplies: member.supplies, units: Array(size).fill(null) };
            if (rows[row].units[unit] || rows[row].supplies !== member.supplies) return false;
            rows[row].units[unit] = member;
            return true;
        };
        // Saved places first; one that no longer works (a copied symbol, a changed supply) is dropped
        const waiting = members.filter(member => {
            const { slot } = member.part;
            const valid = Number.isInteger(slot) && slot >= 0 && slot < size * members.length;
            return !(valid && sit(member, Math.floor(slot / size), slot % size));
        });
        for (const member of waiting) {
            for (let row = 0; ; row += 1) {
                const unit = rows[row] ? rows[row].units.indexOf(null) : 0;
                if (unit >= 0 && sit(member, row, unit)) break;
            }
        }
        for (const { units, supplies } of rows.filter(Boolean)) {
            const { pads, part } = members[0];
            const chip = { name: nextName(), lcsc: part.lcsc, family, supplies, pads, units: units.map(m => m?.comp ?? null) };
            chips.push(chip);
            units.forEach((m, unit) => m && seats.set(m.comp.id, { chip, unit, pads: pads[unit] }));
        }
    }
    return { chips, seats };
}

/**
 * The places to save so that a component moves to a unit of a chip, trading places with
 * whatever is there.
 * @returns {Map<Object, number>} component -> slot, for the whole family
 */
export function moveToUnit({ chips }, comp, chip, unit) {
    const family = chips.filter(c => c.family === chip.family);
    const slots = new Map();
    family.forEach((c, row) => c.units.forEach((other, u) => other && slots.set(other, row * c.units.length + u)));
    const target = family.indexOf(chip) * chip.units.length + unit;
    const there = chip.units[unit];
    if (there) slots.set(there, slots.get(comp));
    slots.set(comp, target);
    return slots;
}

/** Pads of the units no symbol uses, as { chip: 'U4', pads: ['5', '6', '7'] } */
export function spareUnits({ chips }) {
    return chips.flatMap(chip => {
        const used = new Set(chip.pads.filter((_, unit) => chip.units[unit]).flat());
        return chip.pads.filter((_, unit) => !chip.units[unit])
            .map(pads => ({ chip: chip.name, pads: pads.filter(pad => !used.has(pad)).sort(naturally) }));
    });
}

/** The net of a component's pin, as any string that is the same for connected pins */
function pinNets({ components, wires }) {
    const parents = new Map();
    const find = (key) => {
        let root = key;
        while (parents.has(root)) root = parents.get(root);
        return root;
    };
    const join = (a, b) => {
        const [rootA, rootB] = [find(a), find(b)];
        if (rootA !== rootB) parents.set(rootA, rootB);
    };

    const points = [];
    const pinKeys = new Map();
    // Pins and wire ends meet where they lie on one another, give or take rounding
    const keyAt = (p) => {
        let i = points.findIndex(q => Math.abs(q.x - p.x) < 0.05 && Math.abs(q.y - p.y) < 0.05);
        if (i < 0) i = points.push(p) - 1;
        return `at:${i}`;
    };
    for (const comp of components) {
        const kind = classify(comp);
        const w = num(comp.width, 40);
        const h = num(comp.height, 40);
        const keys = (comp.pins || []).map(pin => keyAt(pinWorldPosition(comp, pin, w, h, normalizeRotation(comp.rotation))));
        pinKeys.set(comp, keys);
        if (kind === 'part' || !keys.length) continue;
        const name = kind === 'ground' ? '0' : netFlagName(comp).trim().toLowerCase();
        join(keys[0], `name:${name === 'gnd' ? '0' : name}`);
    }
    const nodes = new Map((wires?.nodes || []).map(n => [n.id, keyAt({ x: num(n.x), y: num(n.y) })]));
    for (const { nodeId1, nodeId2 } of wires?.segments || []) {
        if (nodes.has(nodeId1) && nodes.has(nodeId2)) join(nodes.get(nodeId1), nodes.get(nodeId2));
    }
    return (comp, index) => find(pinKeys.get(comp)[index]);
}
