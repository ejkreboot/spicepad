/**
 * SchematicExporter - Draws the schematic as an image or PDF, cropped to its contents.
 *
 * Uses the editor's own drawing code on an off-screen canvas, leaving out everything
 * that belongs to editing: grid, crosshair, selection, hover and placement previews,
 * and the red marking of unconnected pins.
 */

export const SCHEMATIC_FORMATS = {
    png: { mime: 'image/png', ext: 'png', label: 'PNG image' },
    jpeg: { mime: 'image/jpeg', ext: 'jpg', label: 'JPEG image' },
    webp: { mime: 'image/webp', ext: 'webp', label: 'WebP image' },
    pdf: { mime: 'application/pdf', ext: 'pdf', label: 'PDF document' },
};

const DEFAULT_SCALE = 4; // pixels per schematic unit (100% zoom on screen is 1)
const DEFAULT_PADDING = 20;
const MAX_SIDE = 16000; // canvas limits in current browsers
const MAX_PIXELS = 40e6;
const PT_PER_UNIT = 0.75; // a schematic unit prints like a CSS pixel, 1/96 inch

export class SchematicExporter {
    constructor(app) {
        this.app = app;
    }

    /**
     * @param {Object} [options]
     * @param {'png'|'jpeg'|'webp'|'pdf'} [options.format]
     * @param {number} [options.scale] - Pixels per schematic unit
     * @param {number} [options.maxSize] - Cap on the longer side, in pixels
     * @param {number} [options.padding] - Margin around the drawing, in schematic units
     * @param {string} [options.background] - CSS color, or 'transparent' (PNG and WebP)
     * @param {boolean} [options.probes] - Include probes
     * @returns {Promise<{ blob: Blob, canvas: HTMLCanvasElement, format: string, width: number, height: number, scale: number }>}
     */
    async export({
        format = 'png', scale = DEFAULT_SCALE, maxSize, padding = DEFAULT_PADDING,
        background = '#ffffff', probes = true,
    } = {}) {
        if (format === 'jpg') format = 'jpeg';
        const type = Object.hasOwn(SCHEMATIC_FORMATS, format) ? SCHEMATIC_FORMATS[format] : null;
        if (!type) {
            throw new Error(`Unknown format "${format}". Use one of: ${Object.keys(SCHEMATIC_FORMATS).join(', ')}.`);
        }
        if (!(Number.isFinite(scale) && scale > 0)) throw new Error('scale must be a positive number.');
        if (!(Number.isFinite(padding) && padding >= 0)) throw new Error('padding must be zero or more.');
        if (maxSize !== undefined && !(Number.isFinite(maxSize) && maxSize >= 1)) {
            throw new Error('maxSize must be a positive number of pixels.');
        }
        const opaque = format === 'jpeg' || format === 'pdf';
        if (opaque && background === 'transparent') background = '#ffffff';

        await this._symbolsReady();
        const ink = this._findInk(probes);
        if (!ink) throw new Error('The schematic is empty.');
        const box = {
            x: ink.x - padding,
            y: ink.y - padding,
            width: ink.width + padding * 2,
            height: ink.height + padding * 2,
        };
        const longest = Math.max(box.width, box.height);
        const usedScale = Math.min(
            scale,
            Math.min(maxSize ?? MAX_SIDE, MAX_SIDE) / longest,
            Math.sqrt(MAX_PIXELS / (box.width * box.height))
        );
        const canvas = this._draw(box, usedScale, { background, probes });

        const blob = format === 'pdf'
            ? await canvasToPdf(canvas, box.width * PT_PER_UNIT, box.height * PT_PER_UNIT)
            : await new Promise((resolve) => canvas.toBlob(resolve, type.mime, 0.95));
        // Browsers silently hand back a PNG for image types they can't write
        if (!blob || blob.type !== type.mime) throw new Error(`This browser could not create a ${type.label}.`);
        return { blob, canvas, format, width: canvas.width, height: canvas.height, scale: usedScale };
    }

    // Symbols are images that load in the background; wait for any still on their way
    async _symbolsReady() {
        const cm = this.app.componentManager;
        const entries = new Set(cm.components
            .filter((c) => !cm._isNetFlag(c))
            .map((c) => cm._getSvgEntry(c))
            .filter((entry) => entry && !entry.ready && !entry.image.complete));
        await Promise.all([...entries].map((entry) => new Promise((resolve) => {
            entry.image.addEventListener('load', resolve);
            entry.image.addEventListener('error', resolve);
        })));
    }

    // The box actually drawn on, in schematic units. Found from the pixels, since labels
    // can be any length and be dragged anywhere.
    _findInk(probes) {
        const rough = this._roughBounds(probes);
        if (!rough) return null;
        const scale = Math.min(1, 4000 / Math.max(rough.width, rough.height));
        const { data, width, height } = (() => {
            const canvas = this._draw(rough, scale, { background: 'transparent', probes });
            return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
        })();
        let minX = width, minY = height, maxX = -1, maxY = -1;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                if (data[(y * width + x) * 4 + 3] === 0) continue;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                maxY = y;
            }
        }
        if (maxX < 0) return null;
        return {
            x: rough.x + minX / scale,
            y: rough.y + minY / scale,
            width: (maxX - minX + 1) / scale,
            height: (maxY - minY + 1) / scale,
        };
    }

    // A box sure to hold everything, found without drawing
    _roughBounds(probes) {
        const { componentManager: cm, probeManager, textManager, wireGraph } = this.app;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        const add = (x, y, w = 0, h = 0) => {
            if (![x, y, w, h].every(Number.isFinite)) return;
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x + w);
            maxY = Math.max(maxY, y + h);
        };
        for (const component of cm.components) {
            const b = cm.getComponentBounds(component);
            add(b.x, b.y, b.width, b.height);
            if (cm._isNetFlag(component)) continue;
            const def = component.meta?.definition;
            const texts = {
                designator: component.meta?.designatorText || def?.designator?.prefix || def?.name || component.name,
                value: component.meta?.valueText || def?.name || component.meta?.definitionId,
            };
            for (const [type, text] of Object.entries(texts)) {
                const label = cm._getLabelBounds(component, type, text);
                if (label) add(label.x, label.y, label.width, label.height);
            }
        }
        for (const segment of wireGraph.getAllSegments()) {
            for (const id of [segment.nodeId1, segment.nodeId2]) {
                const node = wireGraph.getNode(id);
                if (node) add(node.x, node.y);
            }
        }
        for (const text of textManager.texts) {
            const b = textManager._getTextBounds(text);
            if (b) add(b.x, b.y, b.width, b.height);
        }
        if (probes) {
            for (const probe of probeManager.probes) {
                const reach = 60 + String(probe.label ?? '').length * 10;
                add(probe.x - reach, probe.y - reach, reach * 2, reach * 2);
            }
        }
        if (!Number.isFinite(minX)) return null;
        const margin = 60; // pin names, symbol art outside its box
        return {
            x: minX - margin,
            y: minY - margin,
            width: maxX - minX + margin * 2,
            height: maxY - minY + margin * 2,
        };
    }

    // Draw a box of the schematic at 100% zoom through a scaled-up canvas, so lines and
    // text keep the proportions they have on screen
    _draw(box, scale, { background, probes }) {
        const { viewport, wireEditor, componentManager: cm, probeManager, textManager } = this.app;
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(box.width * scale));
        canvas.height = Math.max(1, Math.round(box.height * scale));
        const ctx = canvas.getContext('2d');
        if (background !== 'transparent') {
            ctx.fillStyle = '#ffffff';
            ctx.fillStyle = background; // ignored by the canvas if it isn't a color
            ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        ctx.scale(scale, scale);

        const none = new Set();
        const restore = [
            override(viewport, { ctx, zoom: 1, panX: -box.x, panY: -box.y }),
            override(wireEditor, { hoveredSegment: null, hoveredNode: null, selectedSegmentIds: none, previewPath: null }),
            override(cm, {
                hoverComponent: null, selectedComponentIds: none, hoverLabelHit: null, floatingPinColor: cm.pinFill,
            }),
            override(probeManager, { selectedProbeIds: none }),
            override(textManager, { hoverText: null, selectedTextIds: none }),
        ];
        try {
            // Same order as on screen
            wireEditor._render(ctx, viewport);
            cm._renderComponents(ctx, viewport);
            if (probes) probeManager._renderProbes(ctx, viewport);
            textManager._render(ctx, viewport);
        } finally {
            restore.forEach((undo) => undo());
        }
        return canvas;
    }
}

function override(target, values) {
    const saved = Object.fromEntries(Object.keys(values).map((key) => [key, target[key]]));
    Object.assign(target, values);
    return () => Object.assign(target, saved);
}

/** A one-page PDF holding the canvas as a lossless image that fills the page */
async function canvasToPdf(canvas, pageWidth, pageHeight) {
    const { width, height } = canvas;
    const rgba = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    const rgb = new Uint8Array(width * height * 3);
    for (let from = 0, to = 0; from < rgba.length; from += 4) {
        rgb[to++] = rgba[from];
        rgb[to++] = rgba[from + 1];
        rgb[to++] = rgba[from + 2];
    }
    const stream = new Blob([rgb]).stream().pipeThrough(new CompressionStream('deflate'));
    const pixels = new Uint8Array(await new Response(stream).arrayBuffer());

    const w = pageWidth.toFixed(2);
    const h = pageHeight.toFixed(2);
    const content = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    const objects = [
        ['<< /Type /Catalog /Pages 2 0 R >>'],
        ['<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
        [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>`],
        [`<< /Length ${content.length} >>\nstream\n${content}\nendstream`],
        [
            `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB ` +
                `/BitsPerComponent 8 /Filter /FlateDecode /Length ${pixels.length} >>\nstream\n`,
            pixels,
            '\nendstream',
        ],
    ];

    const parts = [];
    let offset = 0;
    const write = (part) => {
        parts.push(part);
        offset += part.length; // strings here are all ASCII
    };
    write('%PDF-1.4\n');
    const offsets = objects.map((body, i) => {
        const start = offset;
        write(`${i + 1} 0 obj\n`);
        body.forEach(write);
        write('\nendobj\n');
        return start;
    });
    const xref = offset;
    write(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
    offsets.forEach((start) => write(`${String(start).padStart(10, '0')} 00000 n \n`));
    write(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(parts, { type: 'application/pdf' });
}

export function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

/** Ask where to save, then create the file (asking first: the prompt needs a recent click) */
export async function saveSchematicAs(exporter, format) {
    const { mime, ext, label } = SCHEMATIC_FORMATS[format];
    const suggestedName = `circuit.${ext}`;
    if (window.showSaveFilePicker) {
        let handle = null;
        try {
            handle = await window.showSaveFilePicker({
                suggestedName,
                types: [{ description: label, accept: { [mime]: [`.${ext}`] } }],
            });
        } catch (error) {
            if (error.name === 'AbortError') return null;
            console.error('Save dialog failed, falling back to download:', error);
        }
        if (handle) {
            const { blob } = await exporter.export({ format });
            const writable = await handle.createWritable();
            await writable.write(blob);
            await writable.close();
            return handle.name;
        }
    }
    let name = window.prompt('Export schematic as:', suggestedName);
    if (!name) return null;
    if (!name.toLowerCase().endsWith(`.${ext}`)) name += `.${ext}`;
    const { blob } = await exporter.export({ format });
    downloadBlob(blob, name);
    return name;
}
