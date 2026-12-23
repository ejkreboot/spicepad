/**
 * EasyEdaExporter - Converts a serialized SpicePad circuit (CircuitPersistence.serialize())
 * into an EasyEDA Pro folder project (.eprj3, client 4.1 or later).
 *
 * Schematic only. Every symbol, device and footprint it uses is embedded in the sheet.
 * Format: https://github.com/easyeda/easyeda-eprj3-format and .../easyeda-format-skill
 *
 * Mapping:
 *  - one SpicePad unit becomes 0.5 EasyEDA units (0.01 inch), so a grid step is 50 mil,
 *    as in the KiCad export; y points up, with the sheet's top left corner at 0,0
 *  - parts become a symbol, a device (value, BOM data) and a placed component
 *  - a part chosen in the Parts window makes its device an LCSC one (Supplier Part and
 *    so on). Where its pad numbering is certain it also gets a footprint, and the pins
 *    are renumbered to the pads. Other parts have none and stay off the PCB, as a single
 *    one would stop EasyEDA from making a board at all; a warning lists them
 *  - symbols sharing a chip (parts/chips.js) become sections of one multi-part component
 *  - simulation sources stay out of the BOM and the PCB
 *  - net flags and grounds become EasyEDA net flags, one symbol per net name
 *  - connected wire segments become one wire, carrying its net's name if it has one
 *  - free text and simulation directives become text; probes are left out
 */

import {
    PAPER_SIZES, classify, labelPosition, localDate, netFlagName, normalizeRotation, num,
    pinWorldPosition, resolveValue, rotateCW, sanitizeProjectName, spiceDirectiveText, svgToShapes
} from './KicadExporter.js';
import { assignedPart, partSpec } from './parts/partMatching.js';
import { writeDrawing, writeFootprint } from './parts/easyEdaFootprints.js';
import { planChips, spareUnits } from './parts/chips.js';
import { easyEdaFootprint, supplierValue } from './parts/partFootprints.js';

const SCALE = 0.5;                 // EasyEDA units (0.01 inch) per SpicePad unit
const GRID = 5;                    // 50 mil
const UNITS_PER_MM = 1 / 0.254;
const MARGIN = 40;
const TITLE_BLOCK = { width: 220, height: 30 };
const FONT = 5;
const PIN_FONT = 4;
const GROUND_NET = 'GND';
const EDITOR_VERSION = '4.1.128';  // the client this was written against
const LOCAL_USER = '0819f05c4eef4c71ace90d822a990e87'; // the owner EasyEDA gives offline projects
const SYMBOL_PART = 2;             // META.docType of a symbol
const SYMBOL_NET_FLAG = 18;
const SYMBOL_SHEET = 20;
const PART_ID = '1';

/**
 * The files of an EasyEDA Pro project holding the circuit, with paths inside its folder.
 * @param {Object} circuit - Output of CircuitPersistence.serialize()
 * @param {Object} [options]
 * @param {string} [options.title] - Project, schematic and sheet name
 * @param {Date} [options.date]
 * @param {() => string} [options.id] - Source of unique 16-digit hex ids (for deterministic tests)
 * @returns {{ projectName: string, files: Array<{ name: string, content: string }>, warnings: string[] }}
 */
export function exportEasyEdaProject(circuit, options = {}) {
    const projectName = sanitizeProjectName(options.title || 'circuit');
    const date = options.date || new Date();
    const id = options.id || randomId;
    const time = date.getTime();
    const client = id();
    const uuids = { board: id(), schematic: id(), sheet: id() };
    const newDoc = (docType, uuid) => new RecordLog(docType, uuid, { client, time });

    const { page, library, warnings } = buildSheet(circuit, { projectName, date, id, uuids, newDoc });

    const config = newDoc('SCH', uuids.schematic);
    config.add('META', 'META', { title: projectName, source: '', board: uuids.board, folder: '', zIndex: 1 });

    const stamp = `${localDate(date)} ${date.toTimeString().slice(0, 8)}`;
    const versioned = { source: '', version: String(time), updateTime: time };
    const project = {
        name: projectName,
        owner_uuid: LOCAL_USER,
        creator_uuid: LOCAL_USER,
        created_at: stamp,
        updated_at: stamp,
        modifier_uuid: LOCAL_USER,
        content: '',
        archive: false,
        cbb_project: 0,
        thumb: '',
        ticket: 1,
        g_ticket: 1,
        boards: [],
        block_symbol_attrs_groups: {},
        default_sheet: '',
        branch_uuid: '',
        pcb_count: 0,
        format: 'folder',
        config: { defaultSheet: '', settings: {} },
        profile: {
            boards: { [uuids.board]: { uuid: uuids.board, title: projectName, zIndex: 1 } },
            schematics: {
                [uuids.schematic]: { uuid: uuids.schematic, name: projectName, board: uuids.board, ...versioned }
            },
            sheets: {
                [uuids.sheet]: {
                    uuid: uuids.sheet, title: projectName, schematic_uuid: uuids.schematic, zIndex: 1, ...versioned
                }
            },
            pcbs: {},
            panels: {},
            blockSymbols: {},
            owner: { uuid: LOCAL_USER },
            simSchematics: {},
            simulations: {}
        }
    };

    const folder = `sch/${projectName}`;
    return {
        projectName,
        files: [
            { name: `${projectName}.eprj3`, content: `${JSON.stringify(project, null, 2)}\n` },
            { name: `${folder}/${projectName}.ecfg`, content: config.toString() },
            { name: `${folder}/${projectName}.esch2`, content: [...library, page].map(String).join('') }
        ],
        warnings
    };
}

/** An EasyEDA document: a header, then one record per line */
class RecordLog {
    constructor(docType, uuid, { client, time }) {
        this.uuid = uuid;
        this.docType = docType;
        this.ticket = 1;
        this.zIndex = 0;
        this.lines = [record({ type: 'DOCHEAD', ticket: 1 }, {
            docType, client, uuid, updateTime: time, version: String(time), editVersion: EDITOR_VERSION, user: {}
        })];
    }

    add(type, id, data) {
        this.ticket += 1;
        this.lines.push(record({ type, ticket: this.ticket, id }, data));
    }

    /** A record with a place in the drawing order */
    draw(type, id, data) {
        this.zIndex += 1;
        this.add(type, id, { groupId: '', locked: false, zIndex: this.zIndex, ...data, yAxisDirection: 'up' });
    }

    /** at: where the value shows; without it the attribute is hidden */
    attr(id, parentId, key, value, { at = null, rotation = 0, fontSize = FONT, align = 'CENTER_MIDDLE', partId = '' } = {}) {
        this.draw('ATTR', id, {
            partId, parentId, key, value: value === null ? null : String(value),
            keyVisible: false, valueVisible: Boolean(at),
            x: at ? round(at.x) : null, y: at ? round(at.y) : null, rotation,
            ...textStyle(fontSize, align)
        });
    }

    toString() {
        return this.lines.join('');
    }
}

function buildSheet(circuit, { projectName, date, id, uuids, newDoc }) {
    const components = Array.isArray(circuit?.components) ? circuit.components : [];
    const wireData = circuit?.wires || { nodes: [], segments: [] };
    const warnings = [];

    // ---------- Collect, in EasyEDA units but still y down and unshifted ----------
    const parts = [];
    const flags = [];
    const pinPoints = [];
    for (const comp of components) {
        const kind = classify(comp);
        const w = num(comp.width, 40);
        const h = num(comp.height, 40);
        const rotation = normalizeRotation(comp.rotation);
        const at = scaled({ x: num(comp.x) + w / 2, y: num(comp.y) + h / 2 });
        const pins = (Array.isArray(comp.pins) ? comp.pins : [])
            .map(pin => scaled(pinWorldPosition(comp, pin, w, h, rotation)));
        if (kind === 'part') {
            parts.push({ comp, w, h, rotation, at, pins });
            pinPoints.push(...pins);
        } else {
            const pin = pins[0] || at;
            flags.push({ comp, kind, w, h, rotation, at, pin, name: kind === 'ground' ? GROUND_NET : flagNetName(comp) });
        }
    }

    const nodes = new Map();
    for (const node of wireData.nodes || []) {
        const p = scaled({ x: num(node.x), y: num(node.y) });
        // Land exactly on the pin a wire goes to, whatever rounding the editor left
        const pin = [...pinPoints, ...flags.map(f => f.pin)]
            .find(q => Math.abs(q.x - p.x) < 0.01 && Math.abs(q.y - p.y) < 0.01);
        nodes.set(node.id, pin || p);
    }
    const segments = [];
    for (const seg of wireData.segments || []) {
        const a = nodes.get(seg.nodeId1);
        const b = nodes.get(seg.nodeId2);
        if (a && b && keyOf(a) !== keyOf(b)) segments.push([a, b]);
    }

    // EasyEDA joins a flag to a part through a wire, so a flag dropped right on a pin
    // moves out a little and gets a short one
    const pinKeys = new Set(pinPoints.map(keyOf));
    for (const flag of flags) {
        const { pin } = flag;
        const wired = segments.some(s => onSegment(pin, s));
        const touching = pinKeys.has(keyOf(pin)) || flags.some(f => f !== flag && keyOf(f.pin) === keyOf(pin));
        if (wired || !touching) continue;
        const dir = facing(pin, flag.at);
        const clear = (p) => !pinKeys.has(keyOf(p))
            && !flags.some(f => f !== flag && onSegment(f.pin, [pin, p]) && keyOf(f.pin) !== keyOf(pin))
            && !segments.some(s => onSegment(p, s));
        const step = [GRID, 2 * GRID, GRID / 2].find(d => clear(offset(pin, dir, d))) ?? GRID / 2;
        const moved = offset(pin, dir, step);
        segments.push([pin, moved]);
        flag.pin = moved;
        flag.at = offset(flag.at, dir, step);
    }

    const pinCounts = new Map();
    for (const p of pinPoints) pinCounts.set(keyOf(p), (pinCounts.get(keyOf(p)) || 0) + 1);
    const wireless = [...pinCounts].filter(([key, n]) => n > 1 && !segments.some(s => onSegment(pointOf(key), s)));
    if (wireless.length) {
        warnings.push(`${wireless.length} place${wireless.length === 1 ? '' : 's'} where parts touch pin to pin with no wire: check those connections in EasyEDA`);
    }

    // ---------- Nets ----------
    // wires: what is joined on the drawing; nets: the same, plus flags sharing a name
    const wires = new Groups();
    for (const [a, b] of segments) wires.join(keyOf(a), keyOf(b));
    const nets = new Groups();
    for (const [a, b] of segments) nets.join(keyOf(a), keyOf(b));
    for (const flag of flags) nets.join(keyOf(flag.pin), `name:${flag.name.toLowerCase()}`);
    const netNames = new Map();
    for (const { pin, name } of flags) {
        const net = nets.find(keyOf(pin));
        if (!netNames.has(net)) netNames.set(net, new Set());
        netNames.get(net).add(name);
    }
    // EasyEDA allows a net one name. Where SpicePad has several, they all become one
    for (const [net, names] of netNames) {
        const list = [...names].sort((a, b) => a.localeCompare(b)); // as NetlistGenerator picks
        const chosen = names.has(GROUND_NET) ? GROUND_NET : list[0];
        // Spellings that differ only in case are the same net in SpicePad anyway
        if (new Set(list.map(n => n.toLowerCase())).size > 1) warnings.push(`Net ${list.join(' = ')} is named ${chosen}`);
        netNames.set(net, chosen);
    }
    for (const flag of flags) flag.net = netNames.get(nets.find(keyOf(flag.pin)));

    // ---------- Symbols and devices ----------
    const symbols = new Map();
    const devices = new Map();
    const footprints = new Map();
    const takenTitles = new Set();
    const uniqueTitle = (base) => {
        let title = base;
        for (let i = 2; takenTitles.has(title); i += 1) title = `${base}_${i}`;
        takenTitles.add(title);
        return title;
    };
    const cached = (map, key, make) => {
        const text = JSON.stringify(key);
        if (!map.has(text)) map.set(text, make());
        return map.get(text);
    };
    const deviceFor = (key, title, attributes) => cached(devices, key, () => {
        const doc = newDoc('DEVICE', id());
        doc.add('META', 'META', { title, tags: [], source: '', images: [], attributes });
        return { doc, title };
    });

    const bbox = new Bounds();
    const placed = [];
    const noFootprint = [];
    const chipPlan = planChips(circuit);
    for (const { comp, w, h, rotation, at, pins } of parts) {
        const def = comp.meta?.definition || {};
        const known = easyEdaFootprint(comp);
        const seat = known?.units ? chipPlan.seats.get(comp.id) : null;
        const units = known?.units ?? [known?.pads || null];
        const footprint = known && cached(footprints, known.drawing ?? known.land, () => {
            const doc = newDoc('FOOTPRINT', id());
            // Drawings may share a title (EasyEDA has several R0603): they go by uuid, and
            // EasyEDA flags the part if its footprint's name is not the one in its library
            const { title } = known.drawing ?? known.land;
            if (known.drawing) writeDrawing(doc, known.drawing, id);
            else writeFootprint(doc, known.land, id);
            return { doc, title };
        });
        const name = String(def.name || comp.name || comp.meta?.definitionId || 'Part');
        const prefix = String(def.designator?.prefix || 'U');
        const svg = comp.meta?.svg ?? def.svg ?? null;
        const pinData = (comp.pins || []).map(p => [p.id, p.name, p.offset?.x, p.offset?.y, p.labelOffset?.x, p.labelOffset?.y]);
        const symbol = cached(symbols, ['part', name, w, h, pinData, svg, units], () =>
            partSymbol(comp, { w, h, svg, units, prefix: seat ? 'U' : prefix, title: uniqueTitle(name) }, { id, newDoc }));

        const part = assignedPart(comp);
        const isSource = partSpec(comp)?.kind === 'source';
        const { text, visible } = resolveValue(comp);
        // EasyEDA flags a part in Device Standardization unless its manufacturer, value, name
        // and so on are as in its own library, where resistors and capacitors go by their value
        const matched = supplierValue(comp);
        const value = matched ?? (text === '~' ? '' : text);
        const attributes = {
            Symbol: symbol.doc.uuid,
            Footprint: footprint?.doc.uuid || '',
            Name: matched ? '={Value}' : part?.mpn || symbol.title,
            Description: String(part?.description || def.description || ''),
            Designator: `${seat ? 'U' : prefix}?`,
            Value: value,
            'Add into BOM': isSource ? 'no' : 'yes',
            'Convert to PCB': footprint && !isSource ? 'yes' : 'no',
            ...(part ? {
                Supplier: 'LCSC',
                'Supplier Part': String(part.lcsc),
                ...(part.drawing?.manufacturer ? { Manufacturer: String(part.drawing.manufacturer) } : {}),
                'Manufacturer Part': String(part.mpn || ''),
                'Supplier Footprint': String(part.package || ''),
                'JLCPCB Part Class': part.library === 'basic' ? 'Basic Part' : 'Extended Part'
            } : {})
        };
        const device = deviceFor(attributes, part?.mpn || [symbol.title, value].filter(Boolean).join(' '), attributes);

        const spot = (type) => {
            const p = labelPosition(comp, type, w, h, rotation);
            return p ? scaled(p) : null;
        };
        const item = {
            symbol, device, footprint, isSource, onBoard: Boolean(footprint && !isSource), at, rotation: (360 - rotation) % 360,
            name: attributes.Name,
            seat, partId: partIdOf(seat?.unit ?? 0),
            designator: seat?.chip.name ?? String(comp.meta?.designatorText || comp.name || comp.id || prefix),
            designatorAt: spot('designator'),
            value,
            valueAt: visible ? spot('value') : null
        };
        placed.push(item);
        if (!isSource && !footprint) noFootprint.push(item.designator);
        for (const p of [...pins, item.designatorAt, item.valueAt].filter(Boolean)) bbox.add(p);
        for (const p of symbol.extents) {
            const r = rotateCW(p, rotation);
            bbox.add({ x: at.x + r.x, y: at.y + r.y });
        }
    }

    for (const { chip, pads } of spareUnits(chipPlan)) {
        warnings.push(`${chip} has an unused section (pads ${pads.join(', ')}): connect its inputs so they do not float`);
    }
    if (noFootprint.length) {
        const list = noFootprint.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
        const shown = list.length > 8 ? `${list.slice(0, 8).join(', ')} and ${list.length - 8} more` : list.join(', ');
        warnings.push(`Left off the PCB, having no footprint: ${shown}`);
    }

    const placedFlags = flags.map((flag) => {
        const { comp, kind, w, h, rotation, pin, net } = flag;
        const isGround = kind === 'ground';
        let symbol;
        let at;
        let turn;
        let nameAt;
        let nameTurn = 0;
        if (isGround) {
            // Keeps SpicePad's own ground drawing, placed by its center
            const svg = comp.meta?.svg ?? comp.meta?.definition?.svg ?? null;
            const offsets = comp.pins?.[0]?.offset;
            symbol = cached(symbols, ['ground', net, w, h, offsets, svg], () =>
                groundSymbol(comp, { net, w, h, svg, title: uniqueTitle(`Ground-${net}`) }, { id, newDoc }));
            at = flag.at;
            turn = (360 - rotation) % 360;
            const label = labelPosition(comp, 'designator', w, h, rotation);
            if (label) {
                // The flag may have been moved off a pin, so keep the label beside it
                const center = scaled({ x: num(comp.x) + w / 2, y: num(comp.y) + h / 2 });
                const p = scaled(label);
                nameAt = { x: p.x + at.x - center.x, y: p.y + at.y - center.y };
            }
        } else {
            symbol = cached(symbols, ['flag', net], () => labelSymbol(net, uniqueTitle(`Net-${net}`), { id, newDoc }));
            const dir = facing(pin, flag.at);
            at = pin;
            turn = { right: 0, up: 90, left: 180, down: 270 }[dir];
            nameAt = offset(pin, dir, symbol.textAt);
            nameTurn = turn % 180;
            bbox.add(offset(pin, dir, symbol.length));
        }
        const device = deviceFor(['flag', symbol.doc.uuid], symbol.title, {
            'Global Net Name': net, Name: net, Description: '', Symbol: symbol.doc.uuid
        });
        bbox.add(pin);
        bbox.add(at);
        if (nameAt) bbox.add(nameAt);
        return { symbol, device, at, rotation: turn, net, nameAt, nameTurn };
    });

    for (const s of segments) s.forEach(p => bbox.add(p));

    const texts = [];
    const addText = (value, at, fontSize) => {
        const lines = value.split('\n');
        texts.push({ value, at, fontSize });
        bbox.add(at);
        bbox.add({
            x: at.x + Math.max(...lines.map(l => l.length)) * fontSize * 0.6,
            y: at.y + lines.length * fontSize * 1.6
        });
    };
    for (const t of circuit?.texts || []) {
        if (t?.content) addText(String(t.content), scaled({ x: num(t.x), y: num(t.y) }), Math.max(2, num(t.fontSize, 14) * SCALE));
    }
    const directives = spiceDirectiveText(circuit?.simulation);
    if (directives) addText(directives, bbox.isEmpty() ? { x: 0, y: 0 } : { x: bbox.minX, y: bbox.maxY + 4 * GRID }, FONT);

    // ---------- Sheet ----------
    const box = bbox.isEmpty() ? { minX: 0, minY: 0, maxX: 0, maxY: 0 } : bbox;
    const paper = choosePaper(box.maxX - box.minX + 2 * MARGIN, box.maxY - box.minY + 2 * MARGIN + TITLE_BLOCK.height);
    const shift = { x: snapUp(MARGIN - box.minX), y: snapUp(MARGIN - box.minY) };
    const place = (p) => ({ x: round(p.x + shift.x), y: round(-(p.y + shift.y)) });

    const frame = sheetSymbol(paper, { title: projectName, date: localDate(date) }, { id, newDoc });
    const frameDevice = deviceFor(['sheet'], frame.title, { Symbol: frame.doc.uuid, Name: frame.title, Description: '' });

    // ---------- Write ----------
    const page = newDoc('SCH_PAGE', uuids.sheet);
    page.add('META', 'META', { title: projectName, schematic: uuids.schematic, source: '', zIndex: 1 });
    page.add('CANVAS', 'CANVAS', { originX: 0, originY: 0, yAxisDirection: 'up' });

    const component = ({ symbol, device, footprint = null, partId = PART_ID, at, rotation }) => {
        const componentId = id();
        const ref = (item) => JSON.stringify({ uuid: item.doc.uuid, name: item.title, source: '' });
        page.draw('COMPONENT', componentId, {
            partId, x: at.x, y: at.y, rotation, isMirror: false,
            attrs: {
                DeviceName: ref(device), Devices: '[]', SymbolName: ref(symbol), Symbols: '[]',
                FootprintName: footprint ? ref(footprint) : '', Footprints: '[]'
            }
        });
        page.attr(id(), componentId, 'Device', device.doc.uuid);
        page.attr(id(), componentId, 'Symbol', symbol.doc.uuid);
        if (footprint) page.attr(id(), componentId, 'Footprint', footprint.doc.uuid);
        return componentId;
    };

    const frameId = component({ symbol: frame, device: frameDevice, at: { x: 0, y: 0 }, rotation: 0 });
    page.attr(id(), frameId, 'Name', frame.title);

    const chipIds = new Map();
    placed.forEach((item, index) => {
        const componentId = component({ ...item, at: place(item.at) });
        const shown = (p) => ({ at: p && place(p) });
        page.attr(id(), componentId, 'Name', item.name);
        page.attr(id(), componentId, 'Designator', item.designator, shown(item.designatorAt));
        page.attr(id(), componentId, 'Value', item.value, shown(item.valueAt));
        // The sections of a chip share its designator and unique id
        const chip = item.seat?.chip ?? item;
        if (!chipIds.has(chip)) chipIds.set(chip, `gge${index + 1}`);
        page.attr(id(), componentId, 'Unique ID', chipIds.get(chip));
        if (item.seat) page.attr(id(), componentId, 'Multi-Part Group', '');
        // EasyEDA reads these from the placed part; the device's own are not enough
        if (item.isSource) page.attr(id(), componentId, 'Add into BOM', 'no');
        if (!item.onBoard) page.attr(id(), componentId, 'Convert to PCB', 'no');
    });

    for (const flag of placedFlags) {
        const componentId = component({ ...flag, at: place(flag.at) });
        page.attr(id(), componentId, 'Global Net Name', flag.net);
        page.attr(id(), componentId, 'Name', flag.net, { at: flag.nameAt && place(flag.nameAt), rotation: flag.nameTurn });
        page.attr(id(), componentId, 'Relevance', '[]');
    }

    const wireGroups = new Map();
    for (const segment of segments) {
        const root = wires.find(keyOf(segment[0]));
        if (!wireGroups.has(root)) wireGroups.set(root, []);
        wireGroups.get(root).push(segment);
    }
    const flaggedWires = new Map(flags.map(f => [wires.find(keyOf(f.pin)), f.net]));
    for (const [root, group] of wireGroups) {
        const wireId = id();
        page.draw('WIRE', wireId, { partId: '' });
        page.attr(id(), wireId, 'NET', flaggedWires.get(root) ?? '');
        page.attr(id(), wireId, 'Relevance', '[]');
        for (const [a, b] of group) {
            const from = place(a);
            const to = place(b);
            page.add('LINE', id(), {
                lineGroup: wireId, startX: from.x, startY: from.y, endX: to.x, endY: to.y,
                ...SHAPE_STYLE, yAxisDirection: 'up'
            });
        }
    }

    for (const { value, at, fontSize } of texts) {
        page.draw('TEXT', id(), { partId: '', ...place(at), rotation: 0, value, ...textStyle(fontSize, 'LEFT_TOP') });
    }

    const library = [frame, ...symbols.values(), ...footprints.values(), ...devices.values()].map(item => item.doc);
    return { page, library, warnings };
}

// ==================== Symbols ====================
// Drawn around the component's center, y up, before rotation

function startSymbol(title, docType, { id, newDoc }, parts = 1) {
    const doc = newDoc('SYMBOL', id());
    doc.add('META', 'META', { title, description: '', tags: [], docType, source: '' });
    doc.add('CANVAS', 'CANVAS', { originX: 0, originY: 0, yAxisDirection: 'up' });
    for (let i = 0; i < parts; i += 1) doc.add('PART', partIdOf(i), { title: parts > 1 ? `${title}.${i + 1}` : title });
    return doc;
}

/** A symbol has one part, or one per section of a chip */
const partIdOf = (unit) => String(unit + 1);

function drawShapes(doc, shapes, id, partId = PART_ID) {
    const p = (point) => ({ x: round(point.x * SCALE), y: round(-point.y * SCALE) });
    for (const shape of shapes) {
        const style = { ...SHAPE_STYLE, fillStyle: shape.filled ? 'SOLID' : 'NONE' };
        const draw = (type, data) => doc.draw(type, id(), { partId, ...data, ...style });
        if (shape.type === 'polyline') {
            const first = shape.points[0];
            const last = shape.points[shape.points.length - 1];
            const closed = shape.points.length > 2 && first.x === last.x && first.y === last.y;
            draw('POLY', { points: shape.points.map(p), closed });
        } else if (shape.type === 'circle') {
            const c = p(shape.center);
            draw('CIRCLE', { centerX: c.x, centerY: c.y, radius: round(shape.r * SCALE) });
        } else if (shape.type === 'arc') {
            const [s, m, e] = [shape.start, shape.mid, shape.end].map(p);
            draw('ARC', { startX: s.x, startY: s.y, referX: m.x, referY: m.y, endX: e.x, endY: e.y });
        } else if (shape.type === 'rect') {
            const a = p(shape.start);
            const b = p(shape.end);
            draw('RECT', { dotX1: a.x, dotY1: a.y, dotX2: b.x, dotY2: b.y, radiusX: 0, radiusY: 0, rotation: 0 });
        }
    }
}

/** rotation: from the connection point toward the body, counterclockwise */
function drawPin(doc, id, { at, rotation, name, number, type = 'Passive', display = true, partId = PART_ID }) {
    const pinId = id();
    doc.draw('PIN', pinId, { partId, display, x: at.x, y: at.y, length: 0, rotation, color: null, pinShape: 'NONE' });
    const options = { partId };
    doc.attr(id(), pinId, 'Pin Name', name, options);
    doc.attr(id(), pinId, 'Pin Number', number, options);
    doc.attr(id(), pinId, 'Pin Type', type, options);
}

function artwork(svg, w, h) {
    const shapes = svg ? svgToShapes(svg, w, h) : [];
    // No artwork: draw the body box, as SpicePad does
    return shapes.length ? shapes : [{ type: 'rect', start: { x: -w / 2, y: -h / 2 }, end: { x: w / 2, y: h / 2 }, filled: false }];
}

/** units: the pad of each pin (or null), once per section of the chip */
function partSymbol(comp, { w, h, svg, units, prefix, title }, context) {
    const doc = startSymbol(title, SYMBOL_PART, context, units.length);
    units.forEach((pads, unit) => partSection(doc, comp, { w, h, svg, pads, prefix, title, partId: partIdOf(unit) }, context));
    const half = { x: w * SCALE / 2, y: h * SCALE / 2 };
    return { doc, title, extents: [{ x: -half.x, y: -half.y }, half] };
}

function partSection(doc, comp, { w, h, svg, pads, prefix, title, partId }, { id }) {
    const def = comp.meta?.definition || {};
    const pins = Array.isArray(comp.pins) ? comp.pins : [];
    drawShapes(doc, artwork(svg, w, h), id, partId);

    // Subcircuit pin names are drawn next to their pins
    if (def.componentType === 'subcircuit') {
        for (const pin of pins) {
            if (!pin.labelOffset || !pin.name) continue;
            const side = Math.sign(num(pin.labelOffset.x) - num(pin.offset?.x));
            const align = side < 0 ? 'RIGHT_MIDDLE' : side > 0 ? 'LEFT_MIDDLE' : 'CENTER_MIDDLE';
            doc.draw('TEXT', id(), {
                partId,
                x: round((num(pin.labelOffset.x) - w / 2) * SCALE),
                y: round(-(num(pin.labelOffset.y) - h / 2) * SCALE),
                rotation: 0, value: String(pin.name), ...textStyle(PIN_FONT, align)
            });
        }
    }

    const used = new Set();
    pins.forEach((pin, index) => {
        let number = String(pads?.[index] ?? pin.id ?? index + 1);
        while (used.has(number)) number = `${number}_`;
        used.add(number);
        const x = num(pin.offset?.x) - w / 2;
        const y = num(pin.offset?.y) - h / 2;
        const sideways = Math.abs(x) * h >= Math.abs(y) * w;
        const rotation = sideways ? (x <= 0 ? 0 : 180) : (y <= 0 ? 270 : 90);
        drawPin(doc, id, { at: { x: round(x * SCALE), y: round(-y * SCALE) }, rotation, name: pin.name || number, number, partId });
    });
    doc.attr(id(), partId, 'Name', title, { partId });
    doc.attr(id(), partId, 'Designator', `${prefix}?`, { partId });
}

function groundSymbol(comp, { net, w, h, svg, title }, context) {
    const doc = startSymbol(title, SYMBOL_NET_FLAG, context);
    drawShapes(doc, artwork(svg, w, h), context.id);
    const offsets = comp.pins?.[0]?.offset || { x: w / 2, y: 0 };
    const at = { x: round((num(offsets.x) - w / 2) * SCALE), y: round(-(num(offsets.y) - h / 2) * SCALE) };
    finishFlag(doc, net, at, 270, context.id);
    return { doc, title };
}

/** A label with its point on the net and its body to the right, wide enough for the name */
function labelSymbol(net, title, context) {
    const doc = startSymbol(title, SYMBOL_NET_FLAG, context);
    const point = 4;
    const length = round(point + net.length * 3.4 + 3);
    doc.draw('POLY', context.id(), {
        partId: PART_ID,
        points: [[0, 0], [point, 4], [length, 4], [length, -4], [point, -4], [0, 0]].map(([x, y]) => ({ x, y })),
        closed: true, ...SHAPE_STYLE
    });
    finishFlag(doc, net, { x: 0, y: 0 }, 0, context.id);
    return { doc, title, length, textAt: (point + length) / 2 };
}

function finishFlag(doc, net, at, rotation, id) {
    drawPin(doc, id, { at, rotation, name: net, number: '1', type: 'IN' });
    doc.attr(id(), PART_ID, 'Global Net Name', net, { partId: PART_ID });
    doc.attr(id(), PART_ID, 'Name', net, { partId: PART_ID });
}

function sheetSymbol(paper, { title, date }, context) {
    const { id } = context;
    const name = `Sheet_${paper.name}`;
    const doc = startSymbol(name, SYMBOL_SHEET, context);
    const right = paper.width - 10;
    const bottom = -(paper.height - 10);
    const box = (x1, y1, x2, y2) => doc.draw('RECT', id(), {
        partId: PART_ID, dotX1: round(x1), dotY1: round(y1), dotX2: round(x2), dotY2: round(y2),
        radiusX: 0, radiusY: 0, rotation: 0, ...SHAPE_STYLE
    });
    box(10, -10, right, bottom);
    box(right - TITLE_BLOCK.width, bottom + TITLE_BLOCK.height, right, bottom);
    const line = (value, y, size) => doc.draw('TEXT', id(), {
        partId: PART_ID, x: round(right - TITLE_BLOCK.width + 6), y: round(bottom + y), rotation: 0,
        value, ...textStyle(size, 'LEFT_MIDDLE')
    });
    line(title, 20, 8);
    line(`${date}  Exported from SpicePad`, 8, FONT);
    doc.attr(id(), PART_ID, 'Name', name, { partId: PART_ID });
    return { doc, title: name };
}

// ==================== Helpers ====================

const SHAPE_STYLE = { strokeColor: null, strokeWidth: 1, strokeStyle: 'SOLID', fillColor: null, fillStyle: 'NONE' };

function textStyle(fontSize, align) {
    return {
        color: null, fillColor: null, fontFamily: null, fontSize, strikeout: false,
        underline: false, italic: false, fontWeight: false, align
    };
}

function record(head, data) {
    return `${JSON.stringify(head)}||${JSON.stringify(data)}|\n`;
}

/** Union-find over strings */
class Groups {
    constructor() {
        this.parents = new Map();
    }
    find(key) {
        let root = key;
        while (this.parents.has(root)) root = this.parents.get(root);
        return root;
    }
    join(a, b) {
        const [rootA, rootB] = [this.find(a), this.find(b)];
        if (rootA !== rootB) this.parents.set(rootA, rootB);
    }
}

class Bounds {
    constructor() {
        Object.assign(this, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
    }
    add({ x, y }) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        this.minX = Math.min(this.minX, x);
        this.minY = Math.min(this.minY, y);
        this.maxX = Math.max(this.maxX, x);
        this.maxY = Math.max(this.maxY, y);
    }
    isEmpty() {
        return !Number.isFinite(this.minX);
    }
}

function choosePaper(width, height) {
    for (const [name, w, h] of PAPER_SIZES) {
        const size = { name, width: w * UNITS_PER_MM, height: h * UNITS_PER_MM };
        if (width <= size.width && height <= size.height) return size;
    }
    return { name: 'Custom', width: snapUp(width), height: snapUp(height) };
}

function scaled(p) {
    return { x: round(p.x * SCALE), y: round(p.y * SCALE) };
}

function round(v) {
    return Math.round(v * 10000) / 10000 || 0; // no -0
}

function snapUp(v) {
    return Math.ceil(v / GRID) * GRID;
}

function keyOf(p) {
    return `${p.x},${p.y}`;
}

function pointOf(key) {
    const [x, y] = key.split(',').map(Number);
    return { x, y };
}

/** A net flag's net, with SpicePad's other names for ground ("0", "gnd") made one */
function flagNetName(comp) {
    const name = netFlagName(comp).trim();
    return ['0', 'gnd'].includes(name.toLowerCase()) ? GROUND_NET : name;
}

/** Which way `to` lies from `from`, on screen (y down) */
function facing(from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 'left' : 'right';
    return dy < 0 ? 'up' : 'down';
}

function offset(p, direction, distance) {
    const [dx, dy] = { right: [1, 0], left: [-1, 0], up: [0, -1], down: [0, 1] }[direction];
    return { x: round(p.x + dx * distance), y: round(p.y + dy * distance) };
}

function onSegment(p, [a, b]) {
    const within = (v, s, e) => v >= Math.min(s, e) - 0.001 && v <= Math.max(s, e) + 0.001;
    if (!within(p.x, a.x, b.x) || !within(p.y, a.y, b.y)) return false;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    return Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) <= 0.001 * length;
}

function randomId() {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
    return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}
