/**
 * partFootprints - Footprints for the EasyEDA export: fetches EasyEDA's own drawing of a
 * chosen part (through /api/footprint) and works out which pad each symbol pin goes to.
 *
 * On an assigned part (comp.meta.part):
 *   drawing - what easyEdaDrawing.js read, saved with the circuit once fetched
 *   pads    - pads the user chose, by pin id, where the names did not settle it
 *   slot    - see chips.js, for packages holding several of the symbol
 */

import { assignedPart, footprintForPart, parseSpiceNumber, partSpec } from './partMatching.js';
import { landFor } from './easyEdaFootprints.js';

const TIMEOUT_MS = 15000;
const AT_ONCE = 3;

// ==================== Pins to pads ====================

const plainName = (name) => String(name ?? '').toUpperCase().replace(/[\u2212\u2013]/g, '-').replace(/[\s_/]/g, '');

const canonical = (table) => {
    const names = new Map(Object.entries(table).flatMap(([role, list]) => list.map(name => [name, role])));
    return (name) => {
        const plain = plainName(name);
        return names.get(plain) ?? plain;
    };
};

const DIODE = canonical({ A: ['ANODE', '+'], K: ['C', 'CATHODE', '-'] });
const POLARIZED = canonical({ '+': ['P', 'POS', 'A', 'ANODE'], '-': ['N', 'NEG', 'K', 'C', 'CATHODE'] });
const BJT = canonical({ B: ['BASE'], C: ['COLLECTOR'], E: ['EMITTER'] });
const OTHER = canonical({
    'IN+': ['+IN', 'INP', 'VIN+', '+VIN', 'NONINVERTING'], 'IN-': ['-IN', 'INN', 'VIN-', '-VIN', 'INVERTING'],
    'V+': ['VCC', 'VDD', 'VCC+', 'VDD+', '+VCC', '+VDD', 'VS+', '+VS'],
    'V-': ['VEE', 'VSS', 'VCC-', 'VDD-', '-VCC', '-VDD', 'VS-', '-VS'],
    OUT: ['OUTPUT', 'VOUT'], G: ['GATE'], D: ['DRAIN'], S: ['SOURCE']
});

/** Pins a part can leave open, whatever the symbol says */
const SPARE = /^(NC|N\.C\.|N\/C|DNC|NULL|BAL(ANCE)?|OFFSET.*|OFF?SETN?\d*)\d*$/i;
const LOOKS_POLARIZED = /electrolytic|tantalum|polymer|niobium|\bcap-(th|smd)_bd|\bcase-[a-e]_/i;

/** What each symbol pin is, in the order of comp.pins, and how to read the drawing's names */
function pinRoles(comp, part) {
    const pins = Array.isArray(comp.pins) ? comp.pins : [];
    const named = (read) => ({ read, roles: pins.map(p => read(p.name)) });
    switch (partSpec(comp)?.kind) {
        case 'resistor':
            return { free: true };
        case 'capacitor':
            // A plain capacitor symbol may have been given a polarized part
            return { free: !LOOKS_POLARIZED.test(`${part.description} ${part.package} ${part.drawing?.title}`) };
        // SPICE diodes list the anode first
        case 'diode': case 'led':
            return { read: DIODE, roles: ['A', 'K'], labels: ['Anode', 'Cathode'], exact: true };
        case 'polarized':
            // The built-in symbol has its plus at pin 2; others say it in their names or not at all
            return comp.meta?.definition?.name === 'Polarized Capacitor'
                ? { read: POLARIZED, roles: ['-', '+'], labels: ['−', '+'], exact: true }
                : { ...named(POLARIZED), exact: true };
        case 'bjt':
            return { ...named(BJT), exact: true };
        default:
            return named(OTHER);
    }
}

/**
 * The drawing's named pins. A single-supply amplifier calls its negative supply GND, which
 * is where a symbol's V- goes if nothing else is.
 */
function namedPins({ drawing }, roles) {
    const groundIsNegative = roles.includes('V-') && !roles.includes('GND') && roles.includes('IN-')
        && !drawing.pins.some(p => OTHER(p.name) === 'V-') && drawing.pins.filter(p => OTHER(p.name) === 'GND').length === 1;
    return groundIsNegative ? drawing.pins.map(p => (OTHER(p.name) === 'GND' ? { ...p, name: 'V-' } : p)) : drawing.pins;
}

/** What to call each symbol pin when asking the user */
export function pinLabels(comp) {
    const { labels } = pinRoles(comp, comp.meta?.part ?? {});
    return (comp.pins || []).map((pin, i) => labels?.[i] ?? String(pin.name || pin.id));
}

/**
 * The pad of each symbol pin on the fetched drawing, or null if that is not certain: a
 * wrong pad number makes a dead board.
 * @returns {null | string[]} in the order of comp.pins
 */
export function matchPads(comp, part) {
    const { drawing } = part;
    const pins = Array.isArray(comp.pins) ? comp.pins : [];
    const nums = [...new Set(drawing.pads.map(p => p.num))];
    const valid = (pads) => (pads.length > 0 && new Set(pads).size === pads.length && pads.every(p => nums.includes(p)) ? pads : null);

    if (part.pads) {
        const chosen = valid(pins.map(p => part.pads[p.id]));
        if (chosen) return chosen;
    }
    const { free, read, roles, exact } = pinRoles(comp, part);
    if (free) return pins.length === 2 && nums.length === 2 ? valid(nums.sort()) : null;
    if (!roles || roles.length !== pins.length || (exact && nums.length !== pins.length)) return null;

    const named = namedPins(part, roles);
    return valid(roles.map(role => {
        // A bare number is an order, not a name: symbols and packages count differently
        if (!role || /^\d+$/.test(role)) return undefined;
        const found = named.filter(p => read(p.name) === role);
        return found.length === 1 && roles.filter(r => r === role).length === 1 ? found[0].num : undefined;
    }));
}

/**
 * For a package holding several of what the symbol shows (a dual op-amp), the pads of
 * each: its own ones, told apart by a letter or digit in the names ("OUTA", "1IN-"), and
 * the shared ones. Null if the package is not like that, or not clearly so.
 * @returns {null | string[][]} per unit, in the order of comp.pins
 */
export function unitPads(comp, part) {
    if (partSpec(comp)?.kind !== 'other') return null;
    const { roles } = pinRoles(comp, part);
    if (new Set(roles).size !== roles.length || roles.some(role => !role || /^\d+$/.test(role))) return null;

    const units = new Map();    // unit number -> role -> pad
    const shared = new Map();   // role -> pad
    for (const { num, name } of namedPins(part, roles)) {
        const whole = OTHER(name);
        if (roles.includes(whole)) {
            if (shared.has(whole)) return null;
            shared.set(whole, num);
            continue;
        }
        const plain = plainName(name);
        const readings = [...plain].flatMap((char, i) => {
            const unit = 'ABCD'.indexOf(char) + 1 || '1234'.indexOf(char) + 1;
            const role = unit ? OTHER(plain.slice(0, i) + plain.slice(i + 1)) : '';
            return roles.includes(role) ? [{ unit, role }] : [];
        });
        if (!readings.length) continue;
        const [{ unit, role }] = readings;
        if (readings.length > 1 || units.get(unit)?.has(role)) return null;
        if (!units.has(unit)) units.set(unit, new Map());
        units.get(unit).set(role, num);
    }
    if (units.size < 2) return null;
    const all = [...units].sort(([a], [b]) => a - b).map(([, own]) => roles.map(role => own.get(role) ?? shared.get(role)));
    const nums = new Set(part.drawing.pads.map(p => p.num));
    const sound = all.every(pads => new Set(pads).size === roles.length && pads.every(pad => nums.has(pad)));
    // Every unit needs the same pins of its own, or a name was misread
    const own = [...units.values()].map(u => [...u.keys()].sort().join());
    return sound && new Set(own).size === 1 && !roles.some(role => shared.has(role) && units.values().next().value.has(role)) ? all : null;
}

/** Named pins of the package that no symbol pin goes to, as "7 OUTB" */
export function unusedPins(part, pads) {
    return part.drawing.pins
        .filter(p => !pads.includes(p.num) && !SPARE.test(p.name.replace(/\s/g, '')))
        .map(p => (p.name && p.name !== p.num ? `${p.num} ${p.name}` : p.num));
}

/**
 * The footprint the EasyEDA export gives a component: EasyEDA's drawing if there is one
 * and the pins are settled, else SpicePad's own for the packages it knows.
 * @returns {null | { drawing?: Object, land?: Object, pads?: string[], units?: string[][] }}
 *   units instead of pads if the package holds several of the symbol: see chips.js
 */
export function easyEdaFootprint(comp) {
    const part = assignedPart(comp);
    if (!part) return null;
    if (isDrawing(part.drawing)) {
        const units = unitPads(comp, part);
        if (units) return { drawing: part.drawing, units };
        const pads = matchPads(comp, part);
        if (pads) return { drawing: part.drawing, pads };
    }
    const known = footprintForPart(comp, part);
    const land = landFor(known?.footprint);
    return land ? { land, pads: known.pads } : null;
}

/**
 * The part's value as EasyEDA writes it ("10kΩ" for "10k"), which its Device Standardization
 * check wants, or null if the part's value is not the schematic's: that should stay visible.
 */
export function supplierValue(comp) {
    const text = String(assignedPart(comp)?.drawing?.value ?? '');
    const wanted = partSpec(comp)?.value;
    // To SPICE M is milli, to EasyEDA mega
    const value = parseSpiceNumber(text.replace(/M(?=[ΩΩ])/, 'meg'));
    return wanted && value && Math.abs(value / wanted - 1) < 1e-6 ? text : null;
}

/** Whether something is a drawing the exporter can write; saved circuits can hold anything */
export function isDrawing(d) {
    const numbers = (...values) => values.every(Number.isFinite);
    return Boolean(d) && typeof d.title === 'string'
        && [d.pins, d.pads, d.holes, d.silk].every(Array.isArray) && d.pads.length > 0
        && d.pins.every(p => typeof p?.num === 'string' && typeof p.name === 'string')
        && d.pads.every(p => typeof p?.num === 'string' && ['RECT', 'OVAL', 'ELLIPSE'].includes(p.shape)
            && [1, 2, 12].includes(p.layer) && numbers(p.x, p.y, p.w, p.h, p.angle)
            && (!p.hole || (['ROUND', 'SLOT'].includes(p.hole.shape) && numbers(p.hole.w, p.hole.h, p.hole.angle))))
        && d.holes.every(h => h && numbers(h.x, h.y, h.r))
        && d.silk.every(s => s && numbers(s.width) && Array.isArray(s.points) && s.points.length > 1
            && s.points.every(p => Array.isArray(p) && p.length === 2 && numbers(...p)));
}

/** Drawings saved before these were read work, but are worth fetching again */
const isComplete = (drawing) => isDrawing(drawing)
    && [drawing.manufacturer, drawing.value].every(v => typeof v === 'string');

// ==================== Lookup ====================

/** Fetches drawings and saves them on every component with that part. */
export class FootprintLookup {
    /**
     * @param {() => Object[]} getComponents
     * @param {() => void} [onChange] - A lookup began or ended
     */
    constructor(getComponents, onChange = () => {}) {
        this.getComponents = getComponents;
        this.onChange = onChange;
        this.running = new Map();   // part number -> promise
        this.failed = new Map();    // part number -> { message, final }
    }

    _parts(code = null) {
        return this.getComponents().map(assignedPart)
            .filter(part => part && (!code || part.lcsc === code));
    }

    /**
     * Fetch what is missing. Never rejects: failures are kept in `failed`.
     * @returns {Promise<string[]>} part numbers still without a drawing that may work another time
     */
    async ensure() {
        const codes = [...new Set(this._parts().filter(p => !isComplete(p.drawing)).map(p => p.lcsc))]
            .filter(code => /^C\d+$/.test(code) && !this.failed.get(code)?.final);
        const queue = [...codes];
        const worker = async () => {
            for (let code = queue.shift(); code; code = queue.shift()) await this._lookUp(code);
        };
        await Promise.all(Array.from({ length: AT_ONCE }, worker));
        return codes.filter(code => this.failed.has(code) && !this.failed.get(code).final
            && this._parts(code).some(part => !isDrawing(part.drawing)));
    }

    _lookUp(code) {
        if (!this.running.has(code)) {
            this.failed.delete(code);
            const run = this._fetch(code).finally(() => {
                this.running.delete(code);
                this.onChange();
            });
            this.running.set(code, run);
            this.onChange();
        }
        return this.running.get(code);
    }

    async _fetch(code) {
        try {
            // The browser may still hold an answer from before these were read
            const outdated = this._parts(code).some(part => isDrawing(part.drawing));
            const response = await fetch(`/api/footprint/${code}`, {
                signal: AbortSignal.timeout(TIMEOUT_MS), cache: outdated ? 'reload' : 'default'
            });
            const answer = await response.json().catch(() => null);
            if (!response.ok || !isDrawing(answer)) {
                // 404 and 422 will be the same next time
                this.failed.set(code, {
                    message: answer?.error || `Footprint lookup failed (${response.status})`,
                    final: response.status === 404 || response.status === 422
                });
                return;
            }
            // Undo may have replaced the components meanwhile, so find them again
            for (const part of this._parts(code)) part.drawing = answer;
        } catch (error) {
            this.failed.set(code, {
                message: error?.name === 'TimeoutError' ? 'The footprint lookup took too long' : 'Could not reach the footprint lookup',
                final: false
            });
        }
    }
}
