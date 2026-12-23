/**
 * easyEdaFootprints - Land patterns for the packages partMatching knows, written as
 * EasyEDA FOOTPRINT documents. An EasyEDA project has to contain its footprints: a name
 * alone, which is all KiCad needs, leaves the part unplaceable.
 *
 * These stand in where EasyEDA's own drawing of a part (partFootprints.js) is missing.
 * Drawn here from package dimensions, not copied from EasyEDA's library. Pad numbers are
 * those of partMatching (diodes: cathode 1). Parts face the way they do in EasyEDA's own
 * library (cathode left; SOT-23 pad 1 bottom right), as JLCPCB's placement angles assume.
 */

const MIL_PER_MM = 1 / 0.0254;
const LAYER = { top: 1, silk: 3, multi: 12, shape: 48 };
const SILK_WIDTH = 0.15;
const SILK_GAP = 0.2;   // between silkscreen and pad edges

/** Two pads on the x axis, pad 1 left. All sizes in mm: pad center, pad size, body size. */
const twoPads = (title, x, [w, h], body, { polarized = false } = {}) => ({
    title, body, polarized,
    pads: [{ num: '1', x: -x, y: 0, w, h }, { num: '2', x, y: 0, w, h }]
});

/** SOT-23 and its smaller relatives: pads 1 and 2 on the right, 3 on the left; y up */
const sot = (title, x, y, [w, h], body) => ({
    title, body, polarized: false,
    pads: [{ num: '1', x, y: -y, w, h }, { num: '2', x, y, w, h }, { num: '3', x: -x, y: 0, w, h }]
});

/** By the KiCad footprint name that footprintFor() gives, without its library */
const LANDS = {
    'R_0402_1005Metric': twoPads('R0402', 0.51, [0.54, 0.64], [1.0, 0.5]),
    'R_0603_1608Metric': twoPads('R0603', 0.825, [0.8, 0.95], [1.6, 0.8]),
    'R_0805_2012Metric': twoPads('R0805', 0.9125, [1.025, 1.4], [2.0, 1.25]),
    'R_1206_3216Metric': twoPads('R1206', 1.4625, [1.125, 1.75], [3.2, 1.6]),
    'R_1210_3225Metric': twoPads('R1210', 1.4625, [1.125, 2.65], [3.2, 2.5]),
    'C_0402_1005Metric': twoPads('C0402', 0.48, [0.56, 0.62], [1.0, 0.5]),
    'C_0603_1608Metric': twoPads('C0603', 0.775, [0.9, 0.95], [1.6, 0.8]),
    'C_0805_2012Metric': twoPads('C0805', 0.95, [1.0, 1.45], [2.0, 1.25]),
    'C_1206_3216Metric': twoPads('C1206', 1.475, [1.15, 1.8], [3.2, 1.6]),
    'C_1210_3225Metric': twoPads('C1210', 1.475, [1.15, 2.7], [3.2, 2.5]),
    'LED_0402_1005Metric': twoPads('LED0402', 0.485, [0.59, 0.64], [1.0, 0.5], { polarized: true }),
    'LED_0603_1608Metric': twoPads('LED0603', 0.7875, [0.875, 0.95], [1.6, 0.8], { polarized: true }),
    'LED_0805_2012Metric': twoPads('LED0805', 0.9375, [0.975, 1.4], [2.0, 1.25], { polarized: true }),
    'LED_1206_3216Metric': twoPads('LED1206', 1.4, [1.25, 1.75], [3.2, 1.6], { polarized: true }),
    'LED_1210_3225Metric': twoPads('LED1210', 1.4, [1.25, 2.65], [3.2, 2.5], { polarized: true }),
    'D_SMA': twoPads('SMA', 2.0, [2.5, 1.8], [4.3, 2.6], { polarized: true }),
    'D_SMB': twoPads('SMB', 2.15, [2.5, 2.3], [4.6, 3.6], { polarized: true }),
    'D_SOD-123': twoPads('SOD-123', 1.65, [0.9, 1.2], [2.7, 1.6], { polarized: true }),
    'D_SOD-123F': twoPads('SOD-123F', 1.65, [1.2, 1.2], [2.7, 1.7], { polarized: true }),
    'D_SOD-323': twoPads('SOD-323', 1.1, [0.8, 0.5], [1.8, 1.3], { polarized: true }),
    'D_SOD-523': twoPads('SOD-523', 0.7, [0.6, 0.5], [1.2, 0.8], { polarized: true }),
    'SOT-23': sot('SOT-23', 0.9375, 0.95, [1.475, 0.6], [1.3, 2.9]),
    'SOT-323_SC-70': sot('SOT-323', 0.95, 0.65, [0.75, 0.5], [1.3, 2.0])
};

/** @param {string} footprint - As footprintFor() gives it, e.g. "Resistor_SMD:R_0603_1608Metric" */
export function landFor(footprint) {
    return LANDS[String(footprint || '').split(':').pop()] || null;
}

/** Silkscreen strokes as lists of points, in mm, clear of every pad */
function silkscreen({ pads, body, polarized }) {
    const reach = (axis, size) => Math.max(...pads.map(p => Math.abs(p[axis]) + p[size] / 2));
    const clear = SILK_GAP + SILK_WIDTH / 2;
    const [halfX, halfY] = body.map(size => size / 2);
    if (pads.length === 2) {
        const y = Math.max(halfY, reach('y', 'h') + clear);
        const x = reach('x', 'w') + clear;
        // A diode's outline is closed at the cathode and open at the anode
        if (polarized) return [[[x - clear, y], [-x, y], [-x, -y], [x - clear, -y]]];
        const inner = pads[1].x - pads[1].w / 2;
        return [y, -y].map(edge => [[-inner, edge], [inner, edge]]);
    }
    const y = Math.max(halfY, reach('y', 'h') + clear);
    // Ends of the body, the lower one running out past pad 1 to mark it
    return [[[-halfX, y], [halfX, y]], [[-halfX, -y], [reach('x', 'w'), -y]]];
}

/**
 * Fill in a FOOTPRINT document with one of the lands above.
 * @param {{ add: (type: string, id: string, data: Object) => void }} doc
 * @param {Object} land - From landFor()
 * @param {() => string} id - Source of unique ids
 */
export function writeFootprint(doc, land, id) {
    const mil = (mm) => Math.round(mm * MIL_PER_MM * 1000) / 1000 || 0;
    const out = new FootprintWriter(doc, id, land.title);
    for (const { num, x, y, w, h } of land.pads) {
        out.pad({ num, layer: LAYER.top, shape: 'RECT', x: mil(x), y: mil(y), w: mil(w), h: mil(h), angle: 0 });
    }
    const line = (layerId, width, points) => out.line(layerId, mil(width), points.map(point => point.map(mil)));
    for (const points of silkscreen(land)) line(LAYER.silk, SILK_WIDTH, points);

    const [x, y] = land.body.map(size => size / 2);
    line(LAYER.shape, 0.05, [[-x, -y], [-x, y], [x, y], [x, -y], [-x, -y]]);
    out.finish();
}

/**
 * As writeFootprint, for a drawing of EasyEDA's (see easyEdaDrawing.js), already in mil.
 * Its library belongs to EasyEDA, for use in EasyEDA: only this export may write these.
 */
export function writeDrawing(doc, drawing, id) {
    const out = new FootprintWriter(doc, id, drawing.title, 'Footprint by EasyEDA / LCSC (easyeda.com)');
    drawing.pads.forEach(pad => out.pad(pad));
    for (const { x, y, r } of drawing.holes) out.fill(LAYER.multi, ['CIRCLE', x, y, r]);
    for (const { width, points, fill } of drawing.silk) {
        if (fill) out.fill(LAYER.silk, out.path(points));
        else out.line(LAYER.silk, width, points);
    }
    out.finish();
}

/** Writes footprint records; sizes in mil, y up, angles counterclockwise */
class FootprintWriter {
    constructor(doc, id, title, description = '') {
        Object.assign(this, { doc, id, title, zIndex: 0 });
        doc.add('META', 'META', { title, description, tags: [], source: '' });
        doc.add('CANVAS', 'CANVAS', {
            originX: 0, originY: 0, unit: 'mm', gridXSize: 10, gridYSize: 10, snapXSize: 1, snapYSize: 1,
            altSnapXSize: 0.1, altSnapYSize: 0.1, gridType: 'NONE', multiGridType: 'NONE', multiGridRatio: 10,
            highlightValue: 0.5, layerBrightness: 'NORMAL'
        });
    }

    draw(type, layerId, data) {
        this.zIndex += 1;
        this.doc.add(type, this.id(), { partitionId: '', groupId: 0, layerId, locked: false, zIndex: this.zIndex, ...data });
    }

    path([first, ...rest]) {
        return [...first, 'L', ...rest.flat()];
    }

    pad({ num, layer, shape, x, y, w, h, angle, plated = true, hole = null }) {
        this.draw('PAD', layer, {
            netName: '', num, centerX: x, centerY: y, padAngle: angle,
            hole: hole && { holeType: hole.shape, width: hole.w, height: hole.h },
            defaultPad: { padType: shape, width: w, height: h, ...(shape === 'RECT' ? { radius: 0 } : {}) },
            specialPad: [], padOffsetX: 0, padOffsetY: 0, relativeAngle: hole?.angle ?? 0,
            plated: Boolean(hole && plated), padType: 'NORMAL',
            topSolderExpansion: null, bottomSolderExpansion: null, topPasteExpansion: null, bottomPasteExpansion: null,
            connectMode: null, spokeSpace: null, spokeWidth: null, spokeAngle: null,
            unusedInnerLayers: [], padLen: 0, attrsMap: {}, propagationDelay: 0
        });
    }

    line(layerId, width, points) {
        this.draw('POLY', layerId, { netName: '', width, path: this.path(points), polyType: 'NORMAL' });
    }

    fill(layerId, path) {
        this.draw('FILL', layerId, { netName: '', width: 0, fillStyle: 'SOLID', path: [path] });
    }

    finish() {
        const attr = (key, value) => this.draw('ATTR', LAYER.silk, {
            parentId: '', x: null, y: null, key, value, keyVisible: false, valueVisible: false,
            fontFamily: 'default', fontSize: 45, strokeWidth: 6, bold: false, italic: false,
            origin: 'LEFT_BOTTOM', angle: 0, reverse: false, expansion: 0, mirror: false
        });
        attr('Footprint', this.title);
        attr('Designator', 'U?');
    }
}
