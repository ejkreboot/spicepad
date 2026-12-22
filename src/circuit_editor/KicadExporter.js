/**
 * KicadExporter - Converts a serialized SpicePad circuit (CircuitPersistence.serialize())
 * into a KiCad schematic (.kicad_sch, KiCad 7+ s-expression format).
 *
 * The schematic is self-contained: every symbol is embedded in lib_symbols, drawn from
 * the SpicePad symbol's SVG, so the file opens without any SpicePad library.
 * exportKicadProject() also writes those symbols as a project library (SpicePad.kicad_sym,
 * with a sym-lib-table and .kicad_pro), so KiCad finds the library the symbols name and
 * its rules check has nothing to report about them. EasyEDA Pro imports that project zipped.
 *
 * Mapping:
 *  - one SpicePad grid step (10 units) becomes 1.27 mm (50 mil, KiCad's default grid)
 *  - parts become symbols (Reference = designator, Value = value text)
 *  - ground symbols become power symbols named GND, with one PWR_FLAG on the ground
 *    net so KiCad's electrical rules check sees it driven, as a KiCad user would add
 *  - net flags become global labels carrying the net name
 *  - wires become wires; junctions are added where three or more connections meet
 *  - a part chosen in the Parts window adds LCSC and MPN fields and, where the pad
 *    numbering is certain, a KiCad footprint with the symbol's pins renumbered to match it
 *  - free text becomes text; simulation directives become a SPICE directive text block
 *  - probes are simulation-only and are left out
 *
 * Coordinates are worked out in KiCad internal units (1 IU = 100 nm) so that wire ends
 * land exactly on the pins they touch, which is how KiCad decides connectivity.
 */

import { assignedPart, footprintFor } from './parts/partMatching.js';

const IU_PER_UNIT = 1270;          // 0.127 mm per SpicePad unit, in 100 nm IU
const IU_PER_MM = 10000;
const GRID_IU = 10 * IU_PER_UNIT;  // 1.27 mm
const LIB_NICKNAME = 'SpicePad';
const FONT_MM = 1.27;
const PIN_FONT_MM = 1.016;
const MIN_STROKE_MM = 0.1524;
const PAGE_MARGIN_IU = 20 * GRID_IU;
const FORMAT_VERSION = 20230121;   // KiCad 7; KiCad 8, 9 and 10 open it too
const LIBRARY_FORMAT_VERSION = 20220914; // KiCad 7 symbol library

// Landscape sizes in mm, smallest first
export const PAPER_SIZES = [
    ['A4', 297, 210],
    ['A3', 420, 297],
    ['A2', 594, 420],
    ['A1', 841, 594],
    ['A0', 1189, 841]
];

/**
 * @param {Object} circuit - Output of CircuitPersistence.serialize()
 * @param {Object} [options]
 * @param {string} [options.title] - Schematic title, also used as the KiCad project name
 * @param {string} [options.date] - Title block date (YYYY-MM-DD)
 * @param {() => string} [options.uuid] - UUID generator (for deterministic tests)
 * @returns {string} .kicad_sch file contents
 */
export function exportKicadSchematic(circuit, options = {}) {
    return buildKicad(circuit, options).schematic;
}

/**
 * The files of a KiCad project holding the circuit, named after options.title:
 * <name>.kicad_pro, <name>.kicad_sch, SpicePad.kicad_sym and sym-lib-table.
 * @param {Object} circuit - Output of CircuitPersistence.serialize()
 * @param {Object} [options] - As for exportKicadSchematic
 * @returns {{ projectName: string, files: Array<{ name: string, content: string }> }}
 */
export function exportKicadProject(circuit, options = {}) {
    const { schematic, library, projectName } = buildKicad(circuit, options);
    const project = {
        meta: { filename: `${projectName}.kicad_pro`, version: 1 },
        sheets: []
    };
    const symLibTable = [
        '(sym_lib_table',
        '  (version 7)',
        `  (lib (name ${q(LIB_NICKNAME)})(type "KiCad")(uri ${q(`\${KIPRJMOD}/${LIB_NICKNAME}.kicad_sym`)})(options "")(descr ${q('Symbols exported from SpicePad')}))`,
        ')',
        ''
    ].join('\n');
    return {
        projectName,
        files: [
            { name: `${projectName}.kicad_pro`, content: `${JSON.stringify(project, null, 2)}\n` },
            { name: `${projectName}.kicad_sch`, content: schematic },
            { name: `${LIB_NICKNAME}.kicad_sym`, content: library },
            { name: 'sym-lib-table', content: symLibTable }
        ]
    };
}

function buildKicad(circuit, options = {}) {
    const title = options.title || 'circuit';
    const projectName = sanitizeProjectName(title);
    const date = options.date || localDate(new Date());
    const uuid = options.uuid || defaultUuid;
    const rootUuid = uuid();

    const components = Array.isArray(circuit?.components) ? circuit.components : [];
    const wireData = circuit?.wires || { nodes: [], segments: [] };

    const libSymbols = new Map();      // signature -> lib symbol record
    const libNames = new Set(['PWR_FLAG']); // reserved for the ground net's flag
    const placed = [];                 // placed symbol records
    const labels = [];                 // global labels
    const pinPoints = [];              // { world: {x,y}, iu: {x,y} }
    const groundPins = [];             // KiCad positions of ground symbol pins
    const bbox = new BBox();
    let powerIndex = 0;

    for (const comp of components) {
        const kind = classify(comp);
        const w = num(comp.width, 40);
        const h = num(comp.height, 40);
        const rotation = normalizeRotation(comp.rotation);
        const centerWorld = { x: num(comp.x) + w / 2, y: num(comp.y) + h / 2 };
        const at = { x: toIU(centerWorld.x), y: toIU(centerWorld.y) };
        const pins = Array.isArray(comp.pins) ? comp.pins : [];

        const pinIUs = pins.map(pin => {
            const local = { x: toIU(num(pin.offset?.x) - w / 2), y: toIU(num(pin.offset?.y) - h / 2) };
            const r = rotateCW(local, rotation);
            const iu = { x: at.x + r.x, y: at.y + r.y };
            pinPoints.push({ world: pinWorldPosition(comp, pin, w, h, rotation), iu });
            bbox.add(iu);
            return iu;
        });

        if (kind === 'netflag') {
            const pinWorld = pins[0] ? pinWorldPosition(comp, pins[0], w, h, rotation) : centerWorld;
            const name = netFlagName(comp);
            const towardX = centerWorld.x - pinWorld.x;
            const towardY = centerWorld.y - pinWorld.y;
            let angle;
            if (Math.abs(towardX) >= Math.abs(towardY)) angle = towardX < 0 ? 180 : 0;
            else angle = towardY < 0 ? 90 : 270;
            const anchor = pinIUs[0] || at;
            labels.push({ name, at: anchor, angle });
            // Rough extent of the label body so the page is sized to include it
            const length = (name.length * 0.9 + 3) * IU_PER_MM;
            const dir = { 0: [1, 0], 90: [0, -1], 180: [-1, 0], 270: [0, 1] }[angle];
            bbox.add({ x: anchor.x + dir[0] * length, y: anchor.y + dir[1] * length });
            continue;
        }

        const part = kind === 'part' ? assignedPart(comp) : null;
        const land = part ? footprintFor(comp) : null;
        const lib = getLibSymbol(comp, kind, w, h, libSymbols, libNames, land?.pads);
        for (const ext of lib.extentsIU) {
            bbox.add({ x: at.x + rotateCW(ext, rotation).x, y: at.y + rotateCW(ext, rotation).y });
        }

        const designator = String(comp.meta?.designatorText || comp.name || comp.id || '');
        const fieldAngle = (rotation === 90 || rotation === 270) ? 90 : 0;
        const desigPos = labelPosition(comp, 'designator', w, h, rotation);
        const valuePos = labelPosition(comp, 'value', w, h, rotation);

        let reference;
        let value;
        let referenceVisible;
        let valueVisible;
        let referencePos;
        let valuePosIU;
        if (kind === 'ground') {
            if (pinIUs[0]) groundPins.push({ pin: pinIUs[0], center: at });
            powerIndex += 1;
            reference = `#PWR${String(powerIndex).padStart(2, '0')}`;
            value = 'GND';
            referenceVisible = false;
            // SpicePad shows the ground's name where the designator goes
            valueVisible = Boolean(desigPos);
            referencePos = at;
            valuePosIU = desigPos ? toIUPoint(desigPos) : at;
        } else {
            const { text: valueText, visible } = resolveValue(comp);
            reference = designator || lib.prefix || 'U';
            value = valueText;
            referenceVisible = Boolean(desigPos);
            valueVisible = visible && Boolean(valuePos);
            referencePos = desigPos ? toIUPoint(desigPos) : at;
            valuePosIU = valuePos ? toIUPoint(valuePos) : at;
        }
        if (referenceVisible) bbox.add(referencePos);
        if (valueVisible) bbox.add(valuePosIU);

        placed.push({
            lib,
            at,
            angle: (360 - rotation) % 360,
            reference,
            value,
            referenceVisible,
            valueVisible,
            referencePos,
            valuePos: valuePosIU,
            fieldAngle,
            pinNumbers: lib.pinNumbers,
            footprint: land?.footprint || '',
            part,
            isPower: kind === 'ground'
        });
    }

    // Wires: snap every wire node sitting on a pin to that pin's exact KiCad position
    const nodeIU = new Map();
    const segCount = new Map();
    for (const node of wireData.nodes || []) {
        const pin = pinPoints.find(p => Math.abs(p.world.x - node.x) < 0.01 && Math.abs(p.world.y - node.y) < 0.01);
        nodeIU.set(node.id, pin ? pin.iu : { x: toIU(node.x), y: toIU(node.y) });
    }
    const wires = [];
    for (const seg of wireData.segments || []) {
        const a = nodeIU.get(seg.nodeId1);
        const b = nodeIU.get(seg.nodeId2);
        if (!a || !b || (a.x === b.x && a.y === b.y)) continue;
        wires.push([a, b]);
        bbox.add(a);
        bbox.add(b);
        segCount.set(seg.nodeId1, (segCount.get(seg.nodeId1) || 0) + 1);
        segCount.set(seg.nodeId2, (segCount.get(seg.nodeId2) || 0) + 1);
    }
    const junctions = [];
    const junctionKeys = new Set();
    for (const node of wireData.nodes || []) {
        const degree = (segCount.get(node.id) || 0) + (node.isComponentPin ? 1 : 0);
        if (degree < 3) continue;
        const p = nodeIU.get(node.id);
        const key = `${p.x},${p.y}`;
        if (junctionKeys.has(key)) continue;
        junctionKeys.add(key);
        junctions.push(p);
    }

    // KiCad's ERC reports GND's power-input pins as undriven unless a power output, such
    // as a PWR_FLAG, sits on the net. Put one on the first ground pin, facing a side no
    // wire leaves from, nor the ground symbol itself.
    const side = (from, to) => Math.abs(to.x - from.x) >= Math.abs(to.y - from.y)
        ? (to.x > from.x ? 'right' : 'left')
        : (to.y < from.y ? 'up' : 'down');
    let powerFlag = null;
    if (groundPins.length) {
        const { pin: at, center } = groundPins[0];
        const used = new Set([side(at, center)]);
        for (const [a, b] of wires) {
            for (const [p, o] of [[a, b], [b, a]]) {
                if (p.x !== at.x || p.y !== at.y) continue;
                used.add(side(p, o));
            }
        }
        // Symbol angle (counterclockwise) that turns the upward flag to face each side
        const options = [['right', 270], ['left', 90], ['up', 0], ['down', 180]];
        const [facing, angle] = options.find(([dir]) => !used.has(dir)) || options[2];
        // Where "PWR_FLAG" goes if shown: centered just past the diamond. It is hidden,
        // since it could run into nearby parts; the diamond is KiCad's usual flag mark.
        const sideways = 8 * IU_PER_MM;
        const along = 3.81 * IU_PER_MM;
        const valueAt = {
            right: { x: at.x + sideways, y: at.y },
            left: { x: at.x - sideways, y: at.y },
            up: { x: at.x, y: at.y - along },
            down: { x: at.x, y: at.y + along }
        }[facing];
        powerFlag = { at, angle, valueAt };
        libSymbols.set('__pwr_flag__', powerFlagLibSymbol());
    }

    // Free text
    const texts = [];
    for (const t of circuit?.texts || []) {
        if (!t?.content) continue;
        const sizeMm = Math.max(0.5, num(t.fontSize, 14) * IU_PER_UNIT / IU_PER_MM);
        const at = { x: toIU(num(t.x)), y: toIU(num(t.y)) };
        texts.push({ text: String(t.content), at, sizeMm });
        bbox.add(at);
        const lines = String(t.content).split('\n');
        const longest = Math.max(...lines.map(l => l.length));
        bbox.add({ x: at.x + longest * sizeMm * 0.6 * IU_PER_MM, y: at.y + lines.length * sizeMm * 1.6 * IU_PER_MM });
    }

    // Simulation directives, as a KiCad SPICE directive (text whose lines start with ".")
    const directives = spiceDirectiveText(circuit?.simulation);

    // Page layout: shift everything so it starts inside the margin, on grid
    const content = bbox.isEmpty() ? { minX: 0, minY: 0, maxX: 0, maxY: 0 } : bbox;
    let directiveAt = null;
    let maxY = content.maxY;
    if (directives) {
        directiveAt = { x: content.minX, y: snapUp(content.maxY + 4 * GRID_IU) };
        const lines = directives.split('\n');
        maxY = directiveAt.y + lines.length * FONT_MM * 1.6 * IU_PER_MM;
    }
    const widthMm = (content.maxX - content.minX + 2 * PAGE_MARGIN_IU) / IU_PER_MM;
    const heightMm = (maxY - content.minY + 2 * PAGE_MARGIN_IU) / IU_PER_MM;
    const paper = choosePaper(widthMm, heightMm);
    const offset = {
        x: snapUp(PAGE_MARGIN_IU - content.minX),
        y: snapUp(PAGE_MARGIN_IU - content.minY)
    };
    const P = (p) => `${fmt(p.x + offset.x)} ${fmt(p.y + offset.y)}`;

    // ---------- Write ----------
    const out = [];
    out.push(`(kicad_sch (version ${FORMAT_VERSION}) (generator spicepad)`);
    out.push('');
    out.push(`  (uuid ${rootUuid})`);
    out.push('');
    out.push(paper.custom
        ? `  (paper "User" ${fmt(paper.width * IU_PER_MM)} ${fmt(paper.height * IU_PER_MM)})`
        : `  (paper "${paper.name}")`);
    out.push('');
    out.push('  (title_block');
    out.push(`    (title ${q(title)})`);
    out.push(`    (date ${q(date)})`);
    out.push(`    (comment 1 ${q('Exported from SpicePad')})`);
    out.push('  )');
    out.push('');

    out.push('  (lib_symbols');
    for (const lib of libSymbols.values()) {
        out.push(...lib.lines.map(l => `    ${l}`));
    }
    out.push('  )');
    out.push('');

    for (const j of junctions) {
        out.push(`  (junction (at ${P(j)}) (diameter 0) (color 0 0 0 0)`);
        out.push(`    (uuid ${uuid()})`);
        out.push('  )');
    }
    if (junctions.length) out.push('');

    for (const [a, b] of wires) {
        out.push(`  (wire (pts (xy ${P(a)}) (xy ${P(b)}))`);
        out.push('    (stroke (width 0) (type default))');
        out.push(`    (uuid ${uuid()})`);
        out.push('  )');
    }
    if (wires.length) out.push('');

    for (const t of texts) {
        out.push(`  (text ${q(t.text)} (at ${P(t.at)} 0)`);
        out.push(`    (effects (font (size ${fmt(t.sizeMm * IU_PER_MM)} ${fmt(t.sizeMm * IU_PER_MM)})) (justify left top))`);
        out.push(`    (uuid ${uuid()})`);
        out.push('  )');
    }
    if (directives) {
        out.push(`  (text ${q(directives)} (at ${P(directiveAt)} 0)`);
        out.push(`    (effects (font (size ${FONT_MM} ${FONT_MM})) (justify left top))`);
        out.push(`    (uuid ${uuid()})`);
        out.push('  )');
    }
    if (texts.length || directives) out.push('');

    for (const label of labels) {
        const justify = label.angle === 180 || label.angle === 270 ? 'right' : 'left';
        out.push(`  (global_label ${q(label.name)} (shape passive) (at ${P(label.at)} ${label.angle})`);
        out.push(`    (effects (font (size ${FONT_MM} ${FONT_MM})) (justify ${justify}))`);
        out.push(`    (uuid ${uuid()})`);
        out.push(`    (property "Intersheetrefs" "\${INTERSHEET_REFS}" (at ${P(label.at)} 0)`);
        out.push(`      (effects (font (size ${FONT_MM} ${FONT_MM})) hide)`);
        out.push('    )');
        out.push('  )');
    }
    if (labels.length) out.push('');

    for (const s of placed) {
        out.push(`  (symbol (lib_id ${q(`${LIB_NICKNAME}:${s.lib.name}`)}) (at ${P(s.at)} ${s.angle}) (unit 1)`);
        out.push(`    (in_bom ${s.isPower ? 'no' : 'yes'}) (on_board yes) (dnp no)`);
        out.push(`    (uuid ${uuid()})`);
        out.push(propertyLine('Reference', s.reference, 0, P(s.referencePos), s.fieldAngle, !s.referenceVisible, '    '));
        out.push(propertyLine('Value', s.value, 1, P(s.valuePos), s.fieldAngle, !s.valueVisible, '    '));
        out.push(propertyLine('Footprint', s.footprint, 2, P(s.at), 0, true, '    '));
        out.push(propertyLine('Datasheet', '', 3, P(s.at), 0, true, '    '));
        if (s.part) {
            out.push(propertyLine('LCSC', s.part.lcsc, 4, P(s.at), 0, true, '    '));
            if (s.part.mpn) out.push(propertyLine('MPN', s.part.mpn, 5, P(s.at), 0, true, '    '));
        }
        for (const number of s.pinNumbers) {
            out.push(`    (pin ${q(number)} (uuid ${uuid()}))`);
        }
        out.push('    (instances');
        out.push(`      (project ${q(projectName)}`);
        out.push(`        (path ${q(`/${rootUuid}`)}`);
        out.push(`          (reference ${q(s.reference)}) (unit 1)`);
        out.push('        )');
        out.push('      )');
        out.push('    )');
        out.push('  )');
        out.push('');
    }

    if (powerFlag) {
        const { at, angle, valueAt } = powerFlag;
        // Field angles turn with the symbol, so undo a quarter turn to keep text level
        const fieldAngle = angle === 90 || angle === 270 ? 90 : 0;
        out.push(`  (symbol (lib_id ${q(`${LIB_NICKNAME}:PWR_FLAG`)}) (at ${P(at)} ${angle}) (unit 1)`);
        out.push('    (in_bom no) (on_board yes) (dnp no)');
        out.push(`    (uuid ${uuid()})`);
        out.push(propertyLine('Reference', '#FLG01', 0, P(at), 0, true, '    '));
        out.push(`    (property "Value" "PWR_FLAG" (id 1) (at ${P(valueAt)} ${fieldAngle})`);
        out.push(`      (effects (font (size ${FONT_MM} ${FONT_MM})) hide)`);
        out.push('    )');
        out.push(propertyLine('Footprint', '', 2, P(at), 0, true, '    '));
        out.push(propertyLine('Datasheet', '', 3, P(at), 0, true, '    '));
        out.push(`    (pin "1" (uuid ${uuid()}))`);
        out.push('    (instances');
        out.push(`      (project ${q(projectName)}`);
        out.push(`        (path ${q(`/${rootUuid}`)}`);
        out.push('          (reference "#FLG01") (unit 1)');
        out.push('        )');
        out.push('      )');
        out.push('    )');
        out.push('  )');
        out.push('');
    }

    out.push('  (sheet_instances');
    out.push('    (path "/" (page "1"))');
    out.push('  )');
    out.push(')');
    // The same symbols as a library file, named without the library nickname
    const libraryLines = [`(kicad_symbol_lib (version ${LIBRARY_FORMAT_VERSION}) (generator spicepad)`];
    for (const lib of libSymbols.values()) {
        const [first, ...rest] = lib.lines;
        libraryLines.push(`  ${first.replace(`(symbol "${LIB_NICKNAME}:`, '(symbol "')}`);
        libraryLines.push(...rest.map(l => `  ${l}`));
    }
    libraryLines.push(')');

    return {
        schematic: out.join('\n') + '\n',
        library: libraryLines.join('\n') + '\n',
        projectName
    };
}

// ==================== Library symbols ====================

/**
 * KiCad's standard PWR_FLAG: a small diamond on a stub, with a power-output pin
 */
function powerFlagLibSymbol() {
    const lines = [];
    lines.push(`(symbol ${q(`${LIB_NICKNAME}:PWR_FLAG`)} (power) (pin_numbers hide) (pin_names (offset 0) hide) (in_bom no) (on_board yes)`);
    lines.push(...propertyLine('Reference', '#FLG', 0, '0 1.905', 0, true, '  ').split('\n'));
    lines.push(...propertyLine('Value', 'PWR_FLAG', 1, '0 3.81', 0, false, '  ').split('\n'));
    lines.push(...propertyLine('Footprint', '', 2, '0 0', 0, true, '  ').split('\n'));
    lines.push(...propertyLine('Datasheet', '', 3, '0 0', 0, true, '  ').split('\n'));
    lines.push(`  (property "ki_description" ${q('Marks the ground net as driven, for the electrical rules check')} (at 0 0 0)`);
    lines.push(`    (effects (font (size ${FONT_MM} ${FONT_MM})) hide)`);
    lines.push('  )');
    lines.push('  (symbol "PWR_FLAG_0_0"');
    lines.push('    (pin power_out line (at 0 0 90) (length 0) hide');
    lines.push(`      (name "pwr" (effects (font (size ${FONT_MM} ${FONT_MM}))))`);
    lines.push(`      (number "1" (effects (font (size ${FONT_MM} ${FONT_MM}))))`);
    lines.push('    )');
    lines.push('  )');
    lines.push('  (symbol "PWR_FLAG_0_1"');
    lines.push('    (polyline (pts (xy 0 0) (xy 0 1.27) (xy -1.016 1.905) (xy 0 2.54) (xy 1.016 1.905) (xy 0 1.27))');
    lines.push('      (stroke (width 0) (type default))');
    lines.push('      (fill (type none))');
    lines.push('    )');
    lines.push('  )');
    lines.push(')');
    return { name: 'PWR_FLAG', prefix: '#FLG', lines, pinNumbers: ['1'], extentsIU: [] };
}

/** pads: footprint pad numbers for the pins, in order; without them pins keep their own ids */
function getLibSymbol(comp, kind, w, h, libSymbols, libNames, pads = null) {
    const def = comp.meta?.definition || {};
    const pins = Array.isArray(comp.pins) ? comp.pins : [];
    const svg = comp.meta?.svg ?? def.svg ?? null;
    const isSubcircuit = def.componentType === 'subcircuit';
    const signature = JSON.stringify([
        kind,
        def.name || comp.name,
        w,
        h,
        pins.map(p => [p.id, p.name, p.offset?.x, p.offset?.y, p.labelOffset?.x, p.labelOffset?.y]),
        svg,
        pads
    ]);
    if (libSymbols.has(signature)) return libSymbols.get(signature);

    const baseName = kind === 'ground'
        ? 'GND'
        : sanitizeLibName(def.name || comp.name || comp.meta?.definitionId || 'Part');
    let name = baseName;
    for (let i = 2; libNames.has(name); i += 1) name = `${baseName}_${i}`;
    libNames.add(name);

    const prefix = kind === 'ground' ? '#PWR' : (def.designator?.prefix || 'U');
    const graphics = [];
    const extents = [];
    const addExtent = (p) => extents.push({ x: toIU(p.x), y: toIU(p.y) });

    const shapes = svg ? svgToShapes(svg, w, h) : null;
    if (shapes && shapes.length) {
        for (const shape of shapes) {
            graphics.push(...shapeToKicad(shape));
            for (const p of shapeExtentPoints(shape)) addExtent(p);
        }
    } else {
        // No artwork: draw the body box, as SpicePad does
        const a = { x: -w / 2, y: -h / 2 };
        const b = { x: w / 2, y: h / 2 };
        graphics.push(`(rectangle (start ${lp(a)}) (end ${lp(b)})`);
        graphics.push(`  (stroke (width 0.254) (type default))`);
        graphics.push(`  (fill (type background))`);
        graphics.push(')');
        addExtent(a);
        addExtent(b);
    }

    // Subcircuit pin names are drawn next to their pins
    if (isSubcircuit) {
        for (const pin of pins) {
            if (!pin.labelOffset || !pin.name) continue;
            const pos = { x: num(pin.labelOffset.x) - w / 2, y: num(pin.labelOffset.y) - h / 2 };
            const justify = pin.labelOffset.x < pin.offset.x ? 'right'
                : pin.labelOffset.x > pin.offset.x ? 'left' : '';
            graphics.push(`(text ${q(pin.name)} (at ${lp(pos)} 0)`);
            graphics.push(`  (effects (font (size ${PIN_FONT_MM} ${PIN_FONT_MM}))${justify ? ` (justify ${justify})` : ''})`);
            graphics.push(')');
        }
    }

    const pinNumbers = [];
    const usedNumbers = new Set();
    const pinLines = [];
    pins.forEach((pin, index) => {
        let number = String(pads?.[index] ?? pin.id ?? index + 1);
        while (usedNumbers.has(number)) number = `${number}_`;
        usedNumbers.add(number);
        pinNumbers.push(number);
        const pos = { x: num(pin.offset?.x) - w / 2, y: num(pin.offset?.y) - h / 2 };
        addExtent(pos);
        // Pin orientation: from the connection point toward the body
        let angle;
        if (Math.abs(pos.x) * h >= Math.abs(pos.y) * w) angle = pos.x <= 0 ? 0 : 180;
        else angle = pos.y <= 0 ? 270 : 90;
        const type = kind === 'ground' ? 'power_in' : 'passive';
        const pinName = kind === 'ground' ? 'GND' : String(pin.name || number);
        pinLines.push(`(pin ${type} line (at ${lp(pos)} ${angle}) (length 0)${kind === 'ground' ? ' hide' : ''}`);
        pinLines.push(`  (name ${q(pinName)} (effects (font (size ${FONT_MM} ${FONT_MM}))))`);
        pinLines.push(`  (number ${q(number)} (effects (font (size ${FONT_MM} ${FONT_MM}))))`);
        pinLines.push(')');
    });

    const full = `${LIB_NICKNAME}:${name}`;
    const lines = [];
    lines.push(`(symbol ${q(full)}${kind === 'ground' ? ' (power)' : ''} (pin_numbers hide) (pin_names (offset 0) hide) (in_bom ${kind === 'ground' ? 'no' : 'yes'}) (on_board yes)`);
    lines.push(...propertyLine('Reference', prefix, 0, '0 0', 0, true, '  ').split('\n'));
    lines.push(...propertyLine('Value', kind === 'ground' ? 'GND' : (def.name || name), 1, '0 0', 0, true, '  ').split('\n'));
    lines.push(...propertyLine('Footprint', '', 2, '0 0', 0, true, '  ').split('\n'));
    lines.push(...propertyLine('Datasheet', '', 3, '0 0', 0, true, '  ').split('\n'));
    if (def.description) {
        lines.push(`  (property "ki_description" ${q(def.description)} (at 0 0 0)`);
        lines.push(`    (effects (font (size ${FONT_MM} ${FONT_MM})) hide)`);
        lines.push('  )');
    }
    lines.push(`  (symbol ${q(`${name}_0_1`)}`);
    lines.push(...graphics.map(g => `    ${g}`));
    lines.push('  )');
    lines.push(`  (symbol ${q(`${name}_1_1`)}`);
    lines.push(...pinLines.map(p => `    ${p}`));
    lines.push('  )');
    lines.push(')');

    const record = { name, prefix, lines, pinNumbers, extentsIU: extents };
    libSymbols.set(signature, record);
    return record;
}

/**
 * Parse a SpicePad symbol SVG into shapes in component-local coordinates
 * (SpicePad units, y down, origin at the component's center).
 */
export function svgToShapes(svg, w, h) {
    const rootMatch = svg.match(/<svg\b([^>]*)>/i);
    if (!rootMatch) return [];
    const root = parseAttributes(rootMatch[1]);
    const viewBox = (root.viewBox || '').trim().split(/[\s,]+/).map(Number);
    const vbMinX = Number.isFinite(viewBox[0]) ? viewBox[0] : 0;
    const vbMinY = Number.isFinite(viewBox[1]) ? viewBox[1] : 0;
    const compWidth = parseFloat(root['data-comp-width']) || w;
    const compHeight = parseFloat(root['data-comp-height']) || h;
    const offsetX = parseFloat(root['data-offset-x']) || 0;
    const offsetY = parseFloat(root['data-offset-y']) || 0;
    const sx = w / compWidth;
    const sy = h / compHeight;
    const map = (x, y) => ({
        x: (x - vbMinX - offsetX) * sx - w / 2,
        y: (y - vbMinY - offsetY) * sy - h / 2
    });
    const scaleLen = (v) => v * (sx + sy) / 2;

    const shapes = [];
    const tagRe = /<(path|circle|ellipse|polygon|polyline|rect|line)\b([^>]*?)\/?>/gi;
    let m;
    while ((m = tagRe.exec(svg))) {
        const tag = m[1].toLowerCase();
        const a = parseAttributes(m[2]);
        const stroke = a.stroke && a.stroke !== 'none' ? scaleLen(parseFloat(a['stroke-width']) || 1) : 0;
        const filled = Boolean(a.fill) && a.fill !== 'none' && a.fill !== 'transparent';

        if (tag === 'path') {
            if (a['data-arc'] === 'true') {
                // Symbol-editor arc: center/radius in component coordinates, clockwise on screen
                const cx = (parseFloat(a['data-cx']) || 0) * sx - w / 2;
                const cy = (parseFloat(a['data-cy']) || 0) * sy - h / 2;
                const r = scaleLen(parseFloat(a['data-r']) || 0);
                const start = parseFloat(a['data-start']) || 0;
                let end = parseFloat(a['data-end']) || 0;
                if (end < start) end += Math.PI * 2;
                if (end - start >= Math.PI * 2 - 1e-6) {
                    shapes.push({ type: 'circle', center: { x: cx, y: cy }, r, stroke, filled: false });
                } else {
                    const pt = (t) => ({ x: cx + Math.cos(t) * r, y: cy + Math.sin(t) * r });
                    shapes.push({ type: 'arc', start: pt(start), mid: pt((start + end) / 2), end: pt(end), stroke });
                }
                continue;
            }
            for (const sub of parsePathData(a.d || '')) {
                if (sub.points.length < 2) continue;
                const points = sub.points.map(p => map(p.x, p.y));
                if (sub.closed) points.push({ ...points[0] });
                shapes.push({ type: 'polyline', points, stroke, filled: filled && sub.closed });
            }
        } else if (tag === 'circle') {
            const center = map(parseFloat(a.cx) || 0, parseFloat(a.cy) || 0);
            shapes.push({ type: 'circle', center, r: scaleLen(parseFloat(a.r) || 0), stroke, filled });
        } else if (tag === 'ellipse') {
            const cx = parseFloat(a.cx) || 0;
            const cy = parseFloat(a.cy) || 0;
            const rx = parseFloat(a.rx) || 0;
            const ry = parseFloat(a.ry) || 0;
            const points = [];
            for (let i = 0; i <= 32; i += 1) {
                const t = (i / 32) * Math.PI * 2;
                points.push(map(cx + Math.cos(t) * rx, cy + Math.sin(t) * ry));
            }
            shapes.push({ type: 'polyline', points, stroke, filled });
        } else if (tag === 'polygon' || tag === 'polyline') {
            const nums = (a.points || '').trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
            const points = [];
            for (let i = 0; i + 1 < nums.length; i += 2) points.push(map(nums[i], nums[i + 1]));
            if (points.length < 2) continue;
            if (tag === 'polygon') points.push({ ...points[0] });
            shapes.push({ type: 'polyline', points, stroke, filled: filled && tag === 'polygon' });
        } else if (tag === 'rect') {
            const x = parseFloat(a.x) || 0;
            const y = parseFloat(a.y) || 0;
            const rw = parseFloat(a.width) || 0;
            const rh = parseFloat(a.height) || 0;
            shapes.push({ type: 'rect', start: map(x, y), end: map(x + rw, y + rh), stroke, filled });
        } else if (tag === 'line') {
            const p1 = map(parseFloat(a.x1) || 0, parseFloat(a.y1) || 0);
            const p2 = map(parseFloat(a.x2) || 0, parseFloat(a.y2) || 0);
            shapes.push({ type: 'polyline', points: [p1, p2], stroke, filled: false });
        }
    }
    return shapes;
}

function shapeToKicad(shape) {
    const strokeMm = Math.max(MIN_STROKE_MM, shape.stroke * IU_PER_UNIT / IU_PER_MM);
    const stroke = `(stroke (width ${round4(strokeMm)}) (type default))`;
    const fill = `(fill (type ${shape.filled ? 'outline' : 'none'}))`;
    switch (shape.type) {
        case 'polyline': {
            const pts = shape.points.map(p => `(xy ${lp(p)})`).join(' ');
            return [`(polyline (pts ${pts})`, `  ${stroke}`, `  ${fill}`, ')'];
        }
        case 'circle':
            return [`(circle (center ${lp(shape.center)}) (radius ${fmt(toIU(shape.r))})`, `  ${stroke}`, `  ${fill}`, ')'];
        case 'arc':
            return [`(arc (start ${lp(shape.start)}) (mid ${lp(shape.mid)}) (end ${lp(shape.end)})`, `  ${stroke}`, '  (fill (type none))', ')'];
        case 'rect':
            return [`(rectangle (start ${lp(shape.start)}) (end ${lp(shape.end)})`, `  ${stroke}`, `  ${fill}`, ')'];
        default:
            return [];
    }
}

function shapeExtentPoints(shape) {
    switch (shape.type) {
        case 'polyline': return shape.points;
        case 'circle': return [
            { x: shape.center.x - shape.r, y: shape.center.y - shape.r },
            { x: shape.center.x + shape.r, y: shape.center.y + shape.r }
        ];
        case 'arc': return [shape.start, shape.mid, shape.end];
        case 'rect': return [shape.start, shape.end];
        default: return [];
    }
}

/**
 * Turn SVG path data into subpaths of absolute points. Curves and arcs are sampled.
 * @returns {Array<{points: Array<{x:number,y:number}>, closed: boolean}>}
 */
export function parsePathData(d) {
    const tokens = d.match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [];
    const subpaths = [];
    let current = null;
    let x = 0, y = 0, startX = 0, startY = 0;
    let lastCtrl = null;
    let cmd = null;
    let i = 0;
    const isCmd = (t) => /^[a-zA-Z]$/.test(t);
    const next = () => parseFloat(tokens[i++]);
    const hasNumber = () => i < tokens.length && !isCmd(tokens[i]);
    const lineTo = (nx, ny) => {
        if (!current) {
            current = { points: [{ x, y }], closed: false };
            subpaths.push(current);
        }
        current.points.push({ x: nx, y: ny });
        x = nx;
        y = ny;
    };

    while (i < tokens.length) {
        if (isCmd(tokens[i])) cmd = tokens[i++];
        else if (!cmd) { i += 1; continue; }
        const rel = cmd === cmd.toLowerCase();
        const C = cmd.toUpperCase();
        if (C === 'Z') {
            if (current) {
                current.closed = true;
                current = null;
            }
            x = startX;
            y = startY;
            lastCtrl = null;
            continue;
        }
        if (!hasNumber()) continue;

        if (C === 'M') {
            const nx = next() + (rel ? x : 0);
            const ny = next() + (rel ? y : 0);
            current = { points: [{ x: nx, y: ny }], closed: false };
            subpaths.push(current);
            x = startX = nx;
            y = startY = ny;
            cmd = rel ? 'l' : 'L'; // further pairs are implicit line-tos
            lastCtrl = null;
        } else if (C === 'L') {
            lineTo(next() + (rel ? x : 0), next() + (rel ? y : 0));
            lastCtrl = null;
        } else if (C === 'H') {
            lineTo(next() + (rel ? x : 0), y);
            lastCtrl = null;
        } else if (C === 'V') {
            lineTo(x, next() + (rel ? y : 0));
            lastCtrl = null;
        } else if (C === 'C' || C === 'S') {
            let c1;
            if (C === 'C') c1 = { x: next() + (rel ? x : 0), y: next() + (rel ? y : 0) };
            else c1 = lastCtrl ? { x: 2 * x - lastCtrl.x, y: 2 * y - lastCtrl.y } : { x, y };
            const c2 = { x: next() + (rel ? x : 0), y: next() + (rel ? y : 0) };
            const e = { x: next() + (rel ? x : 0), y: next() + (rel ? y : 0) };
            const s = { x, y };
            for (let k = 1; k <= 12; k += 1) {
                const t = k / 12;
                const mt = 1 - t;
                lineTo(
                    mt * mt * mt * s.x + 3 * mt * mt * t * c1.x + 3 * mt * t * t * c2.x + t * t * t * e.x,
                    mt * mt * mt * s.y + 3 * mt * mt * t * c1.y + 3 * mt * t * t * c2.y + t * t * t * e.y
                );
            }
            lastCtrl = c2;
        } else if (C === 'Q' || C === 'T') {
            let c;
            if (C === 'Q') c = { x: next() + (rel ? x : 0), y: next() + (rel ? y : 0) };
            else c = lastCtrl ? { x: 2 * x - lastCtrl.x, y: 2 * y - lastCtrl.y } : { x, y };
            const e = { x: next() + (rel ? x : 0), y: next() + (rel ? y : 0) };
            const s = { x, y };
            for (let k = 1; k <= 8; k += 1) {
                const t = k / 8;
                const mt = 1 - t;
                lineTo(mt * mt * s.x + 2 * mt * t * c.x + t * t * e.x, mt * mt * s.y + 2 * mt * t * c.y + t * t * e.y);
            }
            lastCtrl = c;
        } else if (C === 'A') {
            const rx = Math.abs(next());
            const ry = Math.abs(next());
            const phi = next() * Math.PI / 180;
            const largeArc = next() !== 0;
            const sweep = next() !== 0;
            const ex = next() + (rel ? x : 0);
            const ey = next() + (rel ? y : 0);
            for (const p of sampleArc(x, y, rx, ry, phi, largeArc, sweep, ex, ey)) lineTo(p.x, p.y);
            lastCtrl = null;
        } else {
            i += 1; // unknown command: skip a number to avoid looping forever
        }
    }
    return subpaths;
}

// SVG endpoint arc -> sampled points (SVG spec, appendix F.6)
function sampleArc(x1, y1, rx, ry, phi, largeArc, sweep, x2, y2) {
    if (rx === 0 || ry === 0) return [{ x: x2, y: y2 }];
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    const dx = (x1 - x2) / 2;
    const dy = (y1 - y2) / 2;
    const x1p = cos * dx + sin * dy;
    const y1p = -sin * dx + cos * dy;
    const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if (lambda > 1) {
        rx *= Math.sqrt(lambda);
        ry *= Math.sqrt(lambda);
    }
    const num2 = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
    const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
    let coef = den === 0 ? 0 : Math.sqrt(Math.max(0, num2 / den));
    if (largeArc === sweep) coef = -coef;
    const cxp = coef * (rx * y1p) / ry;
    const cyp = coef * -(ry * x1p) / rx;
    const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
    const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
    const angle = (ux, uy, vx, vy) => {
        const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
        return a;
    };
    const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    let dTheta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
    if (!sweep && dTheta > 0) dTheta -= Math.PI * 2;
    if (sweep && dTheta < 0) dTheta += Math.PI * 2;
    const steps = Math.max(4, Math.ceil(Math.abs(dTheta) / (Math.PI / 12)));
    const points = [];
    for (let k = 1; k <= steps; k += 1) {
        const t = theta1 + dTheta * (k / steps);
        points.push({
            x: cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin,
            y: cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos
        });
    }
    points[points.length - 1] = { x: x2, y: y2 };
    return points;
}

// ==================== Component helpers ====================

export function classify(comp) {
    const meta = comp.meta || {};
    if (meta.isNetFlag || meta.definition?.isNetFlag) return 'netflag';
    if (meta.isGround || meta.definition?.isGround) return 'ground';
    return 'part';
}

export function netFlagName(comp) {
    return String(comp.meta?.designatorText || comp.meta?.definition?.designator?.prefix || 'NET');
}

export function resolveValue(comp) {
    const meta = comp.meta || {};
    const def = meta.definition || {};
    const valueText = meta.valueText;
    if (valueText !== null && valueText !== undefined && String(valueText).trim() !== '') {
        return { text: String(valueText), visible: true };
    }
    if (def.componentType === 'subcircuit') {
        const name = def.name || meta.definitionId || '';
        if (name) return { text: String(name), visible: true };
    }
    // Not shown in SpicePad, but KiCad wants a value: use the model or part name
    const model = meta.selectedModelName
        || (Array.isArray(def.models) && def.models[0]?.name)
        || def.defaultValue
        || def.name
        || comp.name
        || '~';
    return { text: String(model), visible: false };
}

/** Same placement as ComponentManager._getLabelPosition, in world coordinates. */
export function labelPosition(comp, labelType, w, h, rotation) {
    const labels = comp.meta?.labels;
    const labelIndex = (rotation === 90 || rotation === 270) ? 1 : 0;
    let pos = comp.meta?.labelOverrides?.[labelType]?.[labelIndex] ?? labels?.[labelType]?.[labelIndex];
    if (!labels && !pos) {
        // No label layout: designator above the body, value below it
        pos = labelType === 'designator' ? { x: w / 2, y: -6 } : { x: w / 2, y: h + 6 };
    }
    if (!pos) return null;

    const baseOrientation = labelIndex === 1 ? 90 : 0;
    const relative = ((rotation - baseOrientation) % 360 + 360) % 360;
    const r = rotateCW({ x: num(pos.x) - w / 2, y: num(pos.y) - h / 2 }, relative);
    // SpicePad measures from the rotated bounding box's center
    const bw = (rotation === 90 || rotation === 270) ? h : w;
    const bh = (rotation === 90 || rotation === 270) ? w : h;
    return { x: num(comp.x) + bw / 2 + r.x, y: num(comp.y) + bh / 2 + r.y };
}

/** Same as Component.getPinWorldPosition. */
export function pinWorldPosition(comp, pin, w, h, rotation) {
    const r = rotateCW({ x: num(pin.offset?.x) - w / 2, y: num(pin.offset?.y) - h / 2 }, rotation);
    return { x: num(comp.x) + w / 2 + r.x, y: num(comp.y) + h / 2 + r.y };
}

/** Rotate clockwise on screen (y down), by a multiple of 90 degrees. */
export function rotateCW(p, rotation) {
    switch (rotation) {
        case 90: return { x: -p.y, y: p.x };
        case 180: return { x: -p.x, y: -p.y };
        case 270: return { x: p.y, y: -p.x };
        default: return { x: p.x, y: p.y };
    }
}

export function normalizeRotation(r) {
    const n = ((Math.round(num(r) / 90) * 90) % 360 + 360) % 360;
    return n;
}

export function spiceDirectiveText(simulation) {
    if (!simulation) return '';
    const text = Array.isArray(simulation)
        ? simulation.map(d => (d?.text ?? d)).join('\n')
        : String(simulation);
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
        .map(l => (l.startsWith('.') || l.startsWith('*') || l.startsWith('+')) ? l : `.${l}`);
    return lines.join('\n');
}

// ==================== Formatting ====================

class BBox {
    constructor() {
        this.minX = Infinity;
        this.minY = Infinity;
        this.maxX = -Infinity;
        this.maxY = -Infinity;
    }
    add(p) {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
        this.minX = Math.min(this.minX, p.x);
        this.minY = Math.min(this.minY, p.y);
        this.maxX = Math.max(this.maxX, p.x);
        this.maxY = Math.max(this.maxY, p.y);
    }
    isEmpty() {
        return !Number.isFinite(this.minX);
    }
}

function choosePaper(widthMm, heightMm) {
    for (const [name, w, h] of PAPER_SIZES) {
        if (widthMm <= w && heightMm <= h) return { name, width: w, height: h };
    }
    const width = Math.ceil(widthMm / 10) * 10;
    const height = Math.ceil(heightMm / 10) * 10;
    return { name: 'User', width, height, custom: true };
}

function snapUp(iu) {
    return Math.ceil(iu / GRID_IU) * GRID_IU;
}

function toIU(v) {
    return Math.round(v * IU_PER_UNIT);
}

function toIUPoint(p) {
    return { x: toIU(p.x), y: toIU(p.y) };
}

/** IU -> mm string with at most 4 decimals */
export function localDate(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmt(iu) {
    const v = Math.round(iu) / IU_PER_MM;
    if (Object.is(v, -0) || v === 0) return '0';
    return String(round4(v));
}

function round4(v) {
    return Math.round(v * 10000) / 10000;
}

/** Component-local point (SpicePad units, y down) -> library coordinates (mm, y up) */
function lp(p) {
    return `${fmt(toIU(p.x))} ${fmt(-toIU(p.y))}`;
}

function q(s) {
    return `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n')}"`;
}

function propertyLine(key, value, id, at, angle, hidden, indent) {
    return `${indent}(property ${q(key)} ${q(value)} (id ${id}) (at ${at} ${angle})\n`
        + `${indent}  (effects (font (size ${FONT_MM} ${FONT_MM}))${hidden ? ' hide' : ''})\n`
        + `${indent})`;
}

function parseAttributes(s) {
    const attrs = {};
    const re = /([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = re.exec(s))) attrs[m[1]] = m[3] ?? m[4] ?? '';
    return attrs;
}

export function num(v, fallback = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
}

function sanitizeLibName(name) {
    const cleaned = String(name).trim().replace(/[^A-Za-z0-9_.+-]+/g, '_').replace(/^_+|_+$/g, '');
    return cleaned || 'Part';
}

export function sanitizeProjectName(name) {
    return String(name).replace(/\.(kicad_sch|zip)$/i, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'circuit';
}

function defaultUuid() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
        const r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
}
