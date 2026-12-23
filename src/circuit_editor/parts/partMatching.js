/**
 * partMatching - What real part each schematic symbol needs, and what an assigned
 * JLCPCB part means for the board: its footprint, its pin numbers and its BOM line.
 * Pure functions over component data, so exports and tests can use them without a page.
 *
 * An assigned part lives in comp.meta.part:
 *   { lcsc: 'C25804', mpn, package, description, library, forKey }
 * forKey is the part's spec key when it was chosen. If the value or model changes
 * later the keys differ and the assignment no longer counts (see assignedPart).
 */

/** ngspice scale suffixes. M is milli, as in the simulator; mega is MEG. */
const SCALES = { t: 1e12, g: 1e9, meg: 1e6, k: 1e3, mil: 25.4e-6, m: 1e-3, u: 1e-6, 'µ': 1e-6, 'μ': 1e-6, n: 1e-9, p: 1e-12, f: 1e-15 };

/**
 * A SPICE number ("10k", "100nF", "1Meg", "4.7e3") as ngspice reads it, or null for
 * anything else (expressions, "4k7", empty).
 */
export function parseSpiceNumber(text) {
    const token = String(text ?? '').trim().split(/\s+/)[0];
    const match = token.match(/^\+?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?(meg|mil|[tgkmunpfµμ])?[a-zΩΩ]*$/i);
    if (!match) return null;
    const scale = match[3] ? SCALES[match[3].toLowerCase()] : 1;
    const value = Number((Number(match[1] + (match[2] || '')) * scale).toPrecision(12));
    return Number.isFinite(value) ? value : null;
}

/** 4700 -> "4.7 k", 1e-7 -> "100 n" */
export function formatEngineering(value) {
    const steps = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p'], [1e-15, 'f']];
    const [scale, prefix] = steps.find(([s]) => value >= s * 0.9999999) ?? steps[steps.length - 1];
    return `${Number((value / scale).toPrecision(4))} ${prefix}`;
}

function modelInfo(comp) {
    const meta = comp.meta || {};
    const models = Array.isArray(meta.definition?.models) ? meta.definition.models : [];
    const chosen = models.find(m => m?.name && m.name === meta.selectedModelName) || models[0] || null;
    const custom = [meta.customModelStatement, meta.spiceModel]
        .find(s => typeof s === 'string' && /^\s*\.model\s/i.test(s));
    const statement = custom || chosen?.model || '';
    const [, name, type] = statement.match(/\.model\s+(\S+)\s+([a-z]+)/i) || [];
    return { name: (custom ? name : chosen?.name || name) || '', type: (type || '').toUpperCase() };
}

/**
 * What a component asks for.
 * @returns {null | { kind: string, label: string, key: string, value?: number, polarity?: string }}
 *   null for grounds and net flags; kind 'source' for parts that only exist in simulation
 */
export function partSpec(comp) {
    const meta = comp?.meta || {};
    const def = meta.definition || {};
    if (meta.isNetFlag || def.isNetFlag || meta.isGround || def.isGround) return null;

    const valueText = String(meta.valueText ?? def.defaultValue ?? '').trim();
    const symbol = String(def.name || comp.name || '');
    const make = (kind, label, extra = {}) => ({
        kind, label, ...extra, key: `${kind}|${extra.value ?? label.toLowerCase()}`
    });

    if (def.componentType === 'subcircuit') return make('other', symbol || 'Subcircuit');

    // The symbol's own prefix, since a designator may be renamed to anything
    const prefix = String(def.designator?.prefix || meta.designatorText || '').charAt(0).toUpperCase();
    switch (prefix) {
        case 'R':
        case 'C': {
            const kind = prefix === 'R' ? 'resistor' : /polari[sz]ed|electrolytic|tantalum/i.test(symbol) ? 'polarized' : 'capacitor';
            const value = parseSpiceNumber(valueText);
            return make(kind, valueText || '?', value > 0 ? { value } : {});
        }
        case 'D': {
            const { name } = modelInfo(comp);
            return make(/\bled\b/i.test(symbol) || /led/i.test(name) ? 'led' : 'diode', name || valueText || symbol);
        }
        case 'Q': {
            const { name, type } = modelInfo(comp);
            return make('bjt', name || valueText || symbol, { polarity: type });
        }
        case 'V': case 'I': case 'B': case 'E': case 'F': case 'G': case 'H':
            return make('source', valueText || symbol);
        default:
            return make('other', valueText || modelInfo(comp).name || symbol);
    }
}

/** The part chosen for a component, or null if none was or its value has changed since. */
export function assignedPart(comp) {
    const part = comp?.meta?.part;
    if (!part?.lcsc) return null;
    return part.forKey === partSpec(comp)?.key ? part : null;
}

// ==================== Surface-mount equivalents ====================

/**
 * The symbols' models are mostly through-hole parts. `find` lists searches to try and
 * `mpn` says which results really are the part; `note` tells the user what differs.
 */
const EQUIVALENTS = {
    '2N3904': { find: ['MMBT3904'], mpn: /^S?MMBT3904/i, polarity: 'NPN' },
    '2N2222': { find: ['MMBT2222A'], mpn: /^S?MMBT2222A/i, polarity: 'NPN' },
    '2N3906': { find: ['MMBT3906'], mpn: /^S?MMBT3906/i, polarity: 'PNP' },
    '2N2907': { find: ['MMBT2907A'], mpn: /^S?MMBT2907A/i, polarity: 'PNP' },
    '1N4148': { find: ['1N4148W'], mpn: /^1N4148W/i },
    '1N914': { find: ['1N4148W'], mpn: /^1N4148W/i, note: '1N4148W: same ratings as the 1N914' },
    '1N4007': { find: ['M7 DO-214AC', 'SM4007PL'], mpn: /^(M7|SM4007PL)\b/i },
    '1N4001': { find: ['M7 DO-214AC', 'SM4007PL'], mpn: /^(M7|SM4007PL)\b/i, note: 'Rated 1000 V, above the 1N4001’s 50 V' },
    '1N5819': { find: ['SS14'], mpn: /^SS14\b/i, note: 'SS14: also a 40 V, 1 A Schottky' },
    '1N4728': { find: ['BZT52C3V3'], mpn: /BZT52C3V3/i, note: '3.3 V, but 0.2–0.5 W: the 1N4728 is 1 W' },
    '1N4733': { find: ['BZT52C5V1'], mpn: /BZT52C5V1/i, note: '5.1 V, but 0.2–0.5 W: the 1N4733 is 1 W' },
    '1N4742': { find: ['BZT52C12'], mpn: /BZT52C12/i, note: '12 V, but 0.2–0.5 W: the 1N4742 is 1 W' }
};

/** Equivalents for a model name; copes with "Q2N3904", "D1N4148" and suffixes like 2N2907A. */
export function equivalentFor(spec) {
    if (spec.kind !== 'diode' && spec.kind !== 'bjt') return null;
    const base = spec.label.toUpperCase().match(/^[QD]?([12]N\d{3,4})A?$/)?.[1];
    const found = base ? EQUIVALENTS[base] : null;
    // A model of the wrong polarity is not the part its name says it is
    if (found?.polarity && spec.polarity && spec.polarity !== found.polarity) return null;
    return found || null;
}

/** False if a listing says it is the opposite transistor type (some listings do). */
export function polarityFits(spec, description) {
    if (spec.kind !== 'bjt' || !spec.polarity) return true;
    const opposite = spec.polarity === 'NPN' ? 'PNP' : 'NPN';
    return !new RegExp(`\\b${opposite}\\b`, 'i').test(description || '');
}

// ==================== Footprints ====================

const CHIP_SIZES = {
    '0402': '0402_1005Metric', '0603': '0603_1608Metric', '0805': '0805_2012Metric',
    '1206': '1206_3216Metric', '1210': '1210_3225Metric'
};
export const CHIP_PACKAGES = Object.keys(CHIP_SIZES);

function diodeFootprint(pkg) {
    if (/^SMA\b|^SMA_|^DO-214AC$/.test(pkg)) return 'Diode_SMD:D_SMA';
    if (/^SMB\b|^SMB_|^DO-214AA$/.test(pkg)) return 'Diode_SMD:D_SMB';
    if (/^SOD-123FL?$/.test(pkg)) return 'Diode_SMD:D_SOD-123F';
    if (/^SOD-(123|323|523)$/.test(pkg)) return `Diode_SMD:D_${pkg}`;
    return null;
}

/** Transistor families known to be numbered base 1, emitter 2, collector 3 in SOT-23/SOT-323 */
const BEC_TRANSISTOR = /^S?MMBT(3904|3906|2222A|2907A)/i;

/**
 * The KiCad footprint for a component's assigned part, with the footprint pad each
 * symbol pin goes to. Null unless both are certain: a wrong pad number makes a dead board.
 * @returns {null | { footprint: string, pads: string[] }} pads in the order of comp.pins
 */
export function footprintFor(comp) {
    const part = assignedPart(comp);
    return part ? footprintForPart(comp, part) : null;
}

/** As footprintFor, for a part that has not been assigned. */
export function footprintForPart(comp, part) {
    const spec = partSpec(comp);
    const pins = Array.isArray(comp?.pins) ? comp.pins : [];
    if (!spec || !part) return null;
    const pkg = String(part.package || '').trim().toUpperCase();
    const chip = CHIP_SIZES[pkg];

    switch (spec.kind) {
        case 'resistor':
        case 'capacitor': {
            if (!chip || pins.length !== 2) return null;
            const footprint = spec.kind === 'resistor' ? `Resistor_SMD:R_${chip}` : `Capacitor_SMD:C_${chip}`;
            return { footprint, pads: ['1', '2'] };
        }
        case 'diode':
        case 'led': {
            // SPICE diodes list the anode first; KiCad diode footprints have the cathode on pad 1
            if (pins.length !== 2) return null;
            const footprint = spec.kind === 'led' ? (chip ? `LED_SMD:LED_${chip}` : null) : diodeFootprint(pkg);
            return footprint ? { footprint, pads: ['2', '1'] } : null;
        }
        case 'bjt': {
            if (!BEC_TRANSISTOR.test(part.mpn || '') || pins.length !== 3) return null;
            const footprint = pkg === 'SOT-23' ? 'Package_TO_SOT_SMD:SOT-23'
                : /SOT-323/.test(pkg) ? 'Package_TO_SOT_SMD:SOT-323_SC-70' : null;
            const pads = pins.map(p => ({ B: '1', E: '2', C: '3' })[String(p.name || '').trim().toUpperCase()]);
            return footprint && new Set(pads).size === 3 && !pads.includes(undefined) ? { footprint, pads } : null;
        }
        default:
            return null;
    }
}

// ==================== Grouping and BOM ====================

const naturally = (a, b) => a.localeCompare(b, 'en', { numeric: true });

/**
 * Components needing a real part, one group per distinct part to buy.
 * @returns {{ groups: Array<{ id: string, spec: Object, part: Object|null, stale: boolean, components: Object[], designators: string[] }>, sources: string[] }}
 */
export function groupParts(components = []) {
    const groups = new Map();
    const sources = [];
    for (const comp of components) {
        const spec = partSpec(comp);
        if (!spec) continue;
        const designator = String(comp.meta?.designatorText || comp.name || comp.id || '');
        if (spec.kind === 'source') {
            sources.push(designator);
            continue;
        }
        const part = assignedPart(comp);
        const id = `${spec.key}|${part?.lcsc ?? ''}`;
        if (!groups.has(id)) groups.set(id, { id, spec, part, stale: false, components: [], designators: [] });
        const group = groups.get(id);
        group.components.push(comp);
        group.designators.push(designator);
        if (!part && comp.meta?.part?.lcsc) group.stale = true;
    }
    const list = [...groups.values()];
    for (const group of list) group.designators.sort(naturally);
    list.sort((a, b) => naturally(a.designators[0], b.designators[0]));
    return { groups: list, sources: sources.sort(naturally) };
}

/**
 * Bill of materials in JLCPCB's upload format. Parts with no JLCPCB part chosen are
 * listed with an empty part number, so nothing is dropped silently.
 * @param {Object[]} components
 * @param {Map<string, { chip: { name: string } }>} [seats] - From planChips(): symbols sharing
 *   a chip are listed as that chip
 */
export function buildBomCsv(components, seats = new Map()) {
    const cell = (text) => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
    const rows = [['Comment', 'Designator', 'Footprint', 'JLCPCB Part #']];
    // One line per part number, even when it stands in for two values (1N4148 and 1N914)
    const lines = new Map();
    for (const { id, spec, part, components: members, designators } of groupParts(components).groups) {
        const key = part?.lcsc ?? id;
        if (!lines.has(key)) lines.set(key, { labels: new Set(), designators: [], part });
        const line = lines.get(key);
        line.labels.add(spec.label);
        const chips = new Set(members.map(c => seats.get(c.id)?.chip.name).filter(Boolean));
        line.designators.push(...(chips.size ? chips : designators));
    }
    for (const { labels, designators, part } of lines.values()) {
        rows.push([[...labels].join(' / '), designators.sort(naturally).join(','), part?.package || '', part?.lcsc || '']);
    }
    return `${rows.map(row => row.map(cell).join(',')).join('\r\n')}\r\n`;
}
