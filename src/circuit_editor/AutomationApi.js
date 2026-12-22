/**
 * window.spicepad — a scripting API for driving SpicePad from the browser console
 * or from automation (e.g. an AI agent running JavaScript in the page).
 *
 * Every function returns plain JSON-friendly data. Simulations started through
 * run() use their own ngspice worker, so they never disturb the editor's
 * Run button, plots or debug console. runEditor() goes through the normal UI
 * path instead, for reproducing exactly what a user sees.
 *
 * Quick start (console):
 *   spicepad.help()
 *   spicepad.listComponents()
 *   spicepad.setValue('R15', '2.2k')
 *   await spicepad.run({ sim: 'tran 10u 10m', from: 5e-3 })
 *   await spicepad.plotImage(result, { show: true })   // picture of a run() result
 *   await spicepad.capturePlots({ show: true })        // pictures of the editor's plots
 *   await spicepad.exportSchematic({ format: 'pdf', download: true })
 *
 * Building a circuit (see SchematicApi.js):
 *   spicepad.addPart({ type: 'resistor', designator: 'R1', value: '10k', x: 100, y: 100 })
 *   spicepad.addWire({ from: 'R1.2', to: 'C1.1' })
 *   spicepad.getConnectivity()
 */
import { SimulationRuntimeManager } from './SimulationRuntime.js';
import { createSchematicApi } from './SchematicApi.js';
import { SCHEMATIC_FORMATS, blobToDataUrl, downloadBlob } from './SchematicExporter.js';
import { onNextFrame, plotlyFor } from './plotWindow.js';

const API_VERSION = 4;
const DEFAULT_MAX_POINTS = 2000;
const DEFAULT_IMAGE_SIZE = { width: 800, height: 400 };
const OVERLAY_ID = 'spicepad-image-overlay';
const TRACE_COLORS = ['#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899'];

export function installAutomationApi(app) {
    let runtime = null;
    let running = false;

    const getRuntime = () => {
        if (!runtime) runtime = new SimulationRuntimeManager();
        return runtime;
    };

    const isNetFlag = (c) => Boolean(c?.meta?.isNetFlag || c?.meta?.definition?.isNetFlag);
    const designatorOf = (c) => c?.meta?.designatorText || c?.name || c?.id;

    const findComponent = (designator) => {
        const wanted = String(designator).toUpperCase();
        const matches = app.componentManager.components.filter(
            (c) => !isNetFlag(c) && String(designatorOf(c)).toUpperCase() === wanted
        );
        if (matches.length === 0) throw new Error(`No component named ${designator}.`);
        if (matches.length > 1) throw new Error(`More than one component is named ${designator}.`);
        return matches[0];
    };

    const commitEdit = () => {
        app._saveToLocalStorage();
        app.viewport.render();
    };

    const getSimulation = () => document.getElementById('simulation-preview')?.value || '';

    const setSimulation = (text) => {
        const ta = document.getElementById('simulation-preview');
        if (!ta) throw new Error('Simulation directives box not found.');
        ta.value = String(text ?? '');
        app.simulationController.updateSimulationBadge?.();
        app._saveToLocalStorage();
        return ta.value;
    };

    const schematic = createSchematicApi(app);

    const generate = (sim) => {
        const text = (sim ?? getSimulation()).trim() || 'op';
        return app.netlistGenerator.generateWithMetadata([{ type: 'custom', text }]);
    };

    return (window.spicepad = {
        version: API_VERSION,

        help() {
            return {
                version: API_VERSION,
                functions: {
                    'listComponents()': 'Parts with designator, value and type (net flags excluded).',
                    'getValue(designator)': 'Current value text of one part.',
                    'setValue(designator, value)': 'Change a part value (e.g. setValue("R15", "2.2k")). Returns the old value.',
                    'listNets()': 'Net names as they appear in the netlist.',
                    'listProbes()': 'Placed probes with the net or source each one measures.',
                    'getSimulation() / setSimulation(text)': 'Read or replace the simulation directives box.',
                    'getNetlist({ sim })': 'The netlist the editor would run, plus probe info and the signals plotted.',
                    'run({ sim, netlist, signals, internal, maxPoints, from, to, raw })':
                        'Simulate in a private worker. Returns vectors (downsampled), per-vector stats over [from, to], ngspice measurements and log.',
                    'runEditor()': 'Press the editor Run button and wait; returns what the plotter was given.',
                    'lastEditorRun()': 'Summary of the most recent Run-button results (vector names, probes, signals).',
                    'plotImage(result, { analysis, signals, scale, title, format, width, height, show })':
                        'Draw one analysis of a run() result as an image (PNG data URL by default). scale: db | v | phase for AC.',
                    'capturePlots({ format, width, height, show })':
                        'Images of the plots the editor is showing (Run-button results and the Compare view, if open).',
                    'showImages(images) / hideImages()':
                        'Show images (from plotImage/capturePlots, or data URLs) in a full-page overlay for a screenshot; click it to close.',
                    'exportSchematic({ format, scale, maxSize, padding, background, probes, download, show })':
                        'The schematic as a PNG, JPEG, WebP or PDF, without grid lines and cropped to its contents. '
                        + 'Returns { format, width, height, scale, image } (a data URL; pdf instead of image for PDF). download: true or a file name also saves it.',
                    'saveCircuit()': 'The circuit as the same JSON the Save button writes.',
                    'loadCircuit(json)': 'Replace the circuit with a saved JSON object or string.',
                    'newCircuit({ keepSimulation })': 'Empty the schematic (one undo step). Keeps the simulation directives unless keepSimulation: false.',
                    'listPartTypes({ search })': 'Library part types with their pins (offsets from the symbol\'s top-left), prefix and default value.',
                    'getPart(designator or id)': 'One placed part: id, type, value, position, rotation, bounds, and each pin\'s ref, position and net.',
                    'addPart({ type, designator, value, x, y, rotation, anchor, at, params, snap })':
                        'Place a part. x/y is the top-left of the unrotated symbol, or pass anchor: "<pin>" with at: [x, y] to put that pin there. '
                        + 'Pins snap to the 10-unit grid unless snap: false. Net flags need designator (the net name). Returns getPart() of the new part plus any warnings.',
                    'listSubcircuits()': 'Saved subcircuits: library symbols and ones already used in this circuit, with pins, params and the parts using them.',
                    'addSubcircuit({ name | definition, designator, x, y, rotation, anchor, at, params })':
                        'Place a saved subcircuit by name, or a new one from .subckt text (definition). params sets its parameters.',
                    'deletePart(designator or id, { keepWires })': 'Delete a part. As in the editor, wires touching its pins go with them unless keepWires: true.',
                    'addWire({ from, to, via, route, snap })':
                        'Draw a wire. from/to: a pin ("R1.2", { part, pin }) or a point ({ x, y } / [x, y]). A point in the middle of a wire splits it, making a junction. '
                        + 'via: points to pass through; route: auto | hv | vh for the corners. Returns the points, the net it joined (with its pins), junctions made, crossings and warnings.',
                    'listWires()': 'Every wire run between pins, junctions and loose ends: from, to, points and net.',
                    'deleteWire(target)': 'Delete one wire run: a point on it, { from, to } (its two ends), or a wire object from addWire/listWires.',
                    'getConnectivity()': 'Each net with the pins on it ("R1.2"), plus net flags and probes; unconnectedPins; warnings for pins or wire ends touching a wire without joining it.',
                },
            };
        },

        listComponents() {
            return app.componentManager.components
                .filter((c) => !isNetFlag(c))
                .map((c) => ({
                    designator: designatorOf(c),
                    value: c.meta?.valueText ?? c.meta?.definition?.defaultValue ?? null,
                    type: c.meta?.definition?.componentType || c.name || null,
                    name: c.name || null,
                    id: c.id,
                    x: c.x,
                    y: c.y,
                    rotation: c.rotation || 0,
                }));
        },

        getValue(designator) {
            const c = findComponent(designator);
            return c.meta?.valueText ?? c.meta?.definition?.defaultValue ?? null;
        },

        setValue(designator, value) {
            const c = findComponent(designator);
            if (c.meta?.definition?.componentType === 'subcircuit') {
                throw new Error(`${designator} is a subcircuit instance and has no value.`);
            }
            c.meta = c.meta || {};
            const previous = c.meta.valueText ?? null;
            c.meta.valueText = String(value);
            commitEdit();
            return { designator: designatorOf(c), previous, value: c.meta.valueText };
        },

        listNets() {
            return generate().netNames;
        },

        listProbes() {
            return generate().probeInfo.map(({ label, node, type, sourceName }) => ({
                label,
                node: node ?? null,
                type,
                sourceName: sourceName ?? null,
            }));
        },

        getSimulation,
        setSimulation,

        getNetlist({ sim } = {}) {
            const { netlist, probeInfo, runtimeSignals, analysisType, netNames } = generate(sim);
            return { netlist, analysisType, signals: runtimeSignals, netNames, probes: probeInfo };
        },

        /**
         * Simulate without touching the editor UI.
         * @param {object} [opts]
         * @param {string} [opts.sim] - directives (e.g. 'tran 10u 10m'); defaults to the editor's box
         * @param {string} [opts.netlist] - a complete netlist to run instead of the editor circuit
         * @param {string[]|'all'} [opts.signals] - vector names to return, e.g. ['v(out)'];
         *   defaults to the probed signals (editor circuit) or every top-level vector (raw netlist)
         * @param {boolean} [opts.internal=false] - include subcircuit-internal vectors when signals is 'all'
         * @param {number} [opts.maxPoints=2000] - downsample returned arrays to at most this many points (0 = no limit)
         * @param {number} [opts.from] / [opts.to] - sweep window for stats (time or frequency)
         * @param {boolean} [opts.raw=false] - also return the untouched analyses
         */
        async run(opts = {}) {
            if (running) throw new Error('A spicepad.run() simulation is already in progress.');
            running = true;
            try {
                let netlist = opts.netlist;
                let defaultSignals = null;
                if (!netlist) {
                    const gen = generate(opts.sim);
                    netlist = gen.netlist;
                    defaultSignals = gen.runtimeSignals;
                }

                const result = await getRuntime().runJob({ netlist }, {});
                const wanted = resolveWanted(opts.signals, defaultSignals);
                const analyses = (result.analyses || []).map((a) =>
                    summarizeAnalysis(a, wanted, {
                        internal: Boolean(opts.internal),
                        maxPoints: opts.maxPoints ?? DEFAULT_MAX_POINTS,
                        from: opts.from,
                        to: opts.to,
                    })
                );

                return {
                    success: result.success,
                    failureMessage: result.failureMessage,
                    analyses,
                    measurements: parseMeasurements(result.stdout),
                    log: { stdout: result.stdout, stderr: result.stderr },
                    netlist,
                    ...(opts.raw ? { rawAnalyses: result.analyses } : {}),
                };
            } finally {
                running = false;
            }
        },

        async runEditor() {
            await app.simulationController.runSimulation();
            await nextFrames(app.resultsPlotter.spicePlotsEl); // plots are drawn in requestAnimationFrame
            return this.lastEditorRun();
        },

        lastEditorRun() {
            return (app.simulationController._simResults || []).map((r) => ({
                label: r.label,
                analysisType: r.analysisType,
                success: r.success,
                failureMessage: r.failureMessage ?? null,
                signals: r.runtimeSignals,
                probes: r.probeInfo,
                analyses: (r.analyses || []).map((a) => ({
                    type: a.type,
                    plotName: a.meta?.plotName,
                    hasSweep: Boolean(a.sweep),
                    sweepName: a.sweep?.name ?? null,
                    points: a.sweep?.values?.length ?? 0,
                    vectorCount: a.vectors?.length ?? 0,
                    topLevelVectors: (a.vectors || []).map((v) => v.name).filter((n) => !isInternal(n)),
                    scalars: a.scalars ? Object.keys(a.scalars).filter((n) => !isInternal(n)) : null,
                })),
            }));
        },

        /**
         * Draw one analysis of a run() result as an image, styled like the editor's plots.
         * Uses the (possibly downsampled) arrays in the result.
         * @param {object} result - what run() returned
         * @param {object} [opts]
         * @param {number} [opts.analysis=0] - index into result.analyses
         * @param {string[]} [opts.signals] - vector names to draw; defaults to every vector in the analysis
         * @param {'db'|'v'|'phase'} [opts.scale='db'] - y scale for AC analyses
         * @param {string} [opts.title] - plot title; defaults to the analysis type
         * @param {'png'|'svg'|'jpeg'|'webp'} [opts.format='png']
         * @param {number} [opts.width=800] / [opts.height=400]
         * @param {boolean} [opts.show=false] - also show the image in the overlay (see showImages)
         */
        async plotImage(result, opts = {}) {
            requirePlotly();
            const index = opts.analysis ?? 0;
            const analysis = result?.analyses?.[index];
            if (!analysis) throw new Error(`The result has no analysis at index ${index}.`);
            if (!analysis.sweep) {
                throw new Error(`Analysis ${index} (${analysis.type}) has no sweep to plot; read its scalars instead.`);
            }
            const title = opts.title ?? app.resultsPlotter?.getAnalysisTitle?.(analysis.type) ?? analysis.type;
            const figure = buildFigure(analysis, { signals: opts.signals, scale: opts.scale || 'db', title });
            const shot = await toImage(figure, opts);
            const out = { title, analysisType: analysis.type, ...shot };
            if (opts.show) showImages([{ image: out.image }]); // title is already drawn in the image
            return out;
        },

        /**
         * Images of the plots currently drawn in the editor: the Run-button results panel and,
         * if open, the Compare view. Operating-point tables are not plots and are skipped.
         */
        async capturePlots(opts = {}) {
            requirePlotly();
            // The Results panel and Compare view may be in their own window (see ResultsPanel.js)
            const { panel, compareModal } = app.resultsPanel;
            await nextFrames(panel);
            const areas = [...panel.querySelectorAll('.plot-area'), compareModal?.querySelector('#compare-plot-area')]
                .filter((el) => el?._fullLayout);
            const shots = [];
            for (const el of areas) {
                const container = el.closest('.plot-container');
                const title = container
                    ? container.querySelector('.plot-title')?.textContent.trim() || null
                    : 'Compare analyses';
                shots.push({ id: container?.id || el.id, title, ...(await toImage(el, opts)) });
            }
            if (opts.show && shots.length) showImages(shots);
            return shots;
        },

        showImages(images) {
            showImages(images);
            return { shown: document.querySelectorAll(`#${OVERLAY_ID} img`).length };
        },

        hideImages,

        /**
         * The schematic as an image or PDF: no grid, selection or cursor, cropped to its contents.
         * @param {object} [opts]
         * @param {'png'|'jpeg'|'webp'|'pdf'} [opts.format='png']
         * @param {number} [opts.scale=4] - pixels per schematic unit (reduced for very large schematics)
         * @param {number} [opts.maxSize] - cap on the longer side, in pixels
         * @param {number} [opts.padding=20] - margin in schematic units
         * @param {string} [opts.background='#ffffff'] - CSS color, or 'transparent' for PNG/WebP
         * @param {boolean} [opts.probes=true] - include probes
         * @param {boolean|string} [opts.download=false] - also save it as a file (true, or a file name)
         * @param {boolean} [opts.show=false] - also show it in the overlay (see showImages)
         */
        async exportSchematic({ download = false, show = false, ...opts } = {}) {
            const { blob, canvas, format, width, height, scale } = await app.schematicExporter.export(opts);
            const data = await blobToDataUrl(blob);
            if (download) {
                downloadBlob(blob, typeof download === 'string' ? download : `circuit.${SCHEMATIC_FORMATS[format].ext}`);
            }
            if (show) {
                showImages([{ image: format === 'pdf' ? canvas.toDataURL() : data, title: 'Schematic' }]);
            }
            return { format, width, height, scale, [format === 'pdf' ? 'pdf' : 'image']: data };
        },

        saveCircuit() {
            return app.persistence.serialize(app._componentCounter, app._designatorCounters);
        },

        ...schematic,

        loadCircuit(json) {
            const data = typeof json === 'string' ? JSON.parse(json) : json;
            const counters = app.persistence.deserialize(data);
            app._componentCounter = counters.componentCounter;
            app._designatorCounters = counters.designatorCounters;
            app.undoManager.clear();
            commitEdit();
            return { components: app.componentManager.components.length };
        },
    });
}

// ---------------------------------------------------------------------------
// Plot images
// ---------------------------------------------------------------------------

function requirePlotly() {
    if (!window.Plotly) throw new Error('Plotly is not loaded on this page.');
}

// Two frames of the window an element is in
function nextFrames(el) {
    return new Promise((resolve) => onNextFrame(el, () => onNextFrame(el, resolve)));
}

async function toImage(figureOrElement, { format = 'png', width, height } = {}) {
    const size = {
        width: width ?? DEFAULT_IMAGE_SIZE.width,
        height: height ?? DEFAULT_IMAGE_SIZE.height,
    };
    // A plot on screen belongs to its own window's Plotly
    const plotly = figureOrElement.nodeType ? plotlyFor(figureOrElement) : window.Plotly;
    const image = await plotly.toImage(figureOrElement, { format, ...size });
    return { format, ...size, image };
}

const isCurrentName = (name) => /^i\(/i.test(name);

function axisStyle(title) {
    return {
        title: { text: title, font: { size: 12 } },
        gridcolor: '#e2e8f0',
        zerolinecolor: '#e2e8f0',
        linecolor: '#cbd5e1',
        linewidth: 1,
        mirror: true,
        tickfont: { size: 10 },
        exponentformat: 'SI',
    };
}

// Build a Plotly figure from one summarized analysis (see summarizeAnalysis).
function buildFigure(analysis, { signals, scale, title }) {
    const wanted = signals ? new Set(signals.map((s) => s.toLowerCase())) : null;
    const vectors = analysis.vectors.filter((v) => !wanted || wanted.has(v.name.toLowerCase()));
    if (vectors.length === 0) {
        throw new Error(`None of the requested signals are in this analysis. It has: ${
            analysis.vectors.map((v) => v.name).join(', ') || 'no vectors'}.`);
    }

    const x = analysis.sweep.values;
    const isAc = vectors.some((v) => v.magnitudeDb);
    const hasCurrent = vectors.some((v) => isCurrentName(v.name));
    const hasVoltage = vectors.some((v) => !isCurrentName(v.name));
    const dualAxis = !isAc && hasCurrent && hasVoltage;

    const acY = (v) => {
        if (scale === 'phase') return v.phaseDeg;
        if (scale === 'v') return v.magnitudeDb.map((db) => 10 ** (db / 20));
        return v.magnitudeDb;
    };

    const data = vectors.map((v, i) => ({
        x,
        y: v.magnitudeDb ? acY(v) : v.values,
        type: 'scatter',
        mode: 'lines',
        name: v.name,
        yaxis: dualAxis && isCurrentName(v.name) ? 'y2' : 'y',
        line: { color: TRACE_COLORS[i % TRACE_COLORS.length], width: 2 },
    }));

    let xTitle = analysis.sweep.name || 'sweep';
    if (analysis.type === 'tran') xTitle = 'Time (s)';
    else if (isAc) xTitle = 'Frequency (Hz)';

    let yTitle = hasCurrent && !hasVoltage ? 'Current (A)' : 'Voltage (V)';
    if (isAc) yTitle = { db: 'Magnitude (dB)', v: 'Magnitude', phase: 'Phase (°)' }[scale] || 'Magnitude (dB)';

    const layout = {
        title: { text: title, font: { size: 14 } },
        paper_bgcolor: '#ffffff',
        plot_bgcolor: '#f8fafc',
        font: { color: '#0f172a', size: 11 },
        xaxis: { ...axisStyle(xTitle), ...(isAc ? { type: 'log' } : {}) },
        yaxis: axisStyle(yTitle),
        margin: { t: 40, r: dualAxis ? 70 : 20, b: 80, l: 60 },
        showlegend: true,
        legend: { orientation: 'h', x: 0.5, xanchor: 'center', y: -0.2, yanchor: 'top' },
    };
    if (dualAxis) layout.yaxis2 = { ...axisStyle('Current (A)'), overlaying: 'y', side: 'right' };

    return { data, layout };
}

// images: a plotImage/capturePlots result, an array of them, or data URL strings.
function showImages(images) {
    const list = (Array.isArray(images) ? images : [images])
        .map((img) => (typeof img === 'string' ? { image: img } : img))
        .filter((img) => img?.image);
    if (list.length === 0) throw new Error('No images to show.');

    hideImages();
    const overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.title = 'Click to close';
    overlay.style.cssText = [
        'position:fixed', 'inset:0', 'z-index:2147483647', 'overflow:auto',
        'display:flex', 'flex-wrap:wrap', 'gap:16px', 'align-items:center', 'justify-content:center',
        'padding:24px', 'background:rgba(15,23,42,0.6)', 'cursor:zoom-out',
    ].join(';');

    for (const { image, title } of list) {
        const figure = document.createElement('figure');
        figure.style.cssText = 'margin:0;padding:8px;background:#fff;border-radius:8px;max-width:100%;';
        const img = document.createElement('img');
        img.src = image;
        img.alt = title || 'SpicePad plot';
        img.style.cssText = 'display:block;max-width:100%;max-height:calc(100vh - 100px);';
        figure.appendChild(img);
        if (title) {
            const caption = document.createElement('figcaption');
            caption.textContent = title;
            caption.style.cssText = 'font:12px system-ui,sans-serif;color:#334155;text-align:center;padding-top:4px;';
            figure.appendChild(caption);
        }
        overlay.appendChild(figure);
    }
    overlay.addEventListener('click', hideImages);
    document.body.appendChild(overlay);
}

function hideImages() {
    const existing = document.getElementById(OVERLAY_ID);
    existing?.remove();
    return { hidden: Boolean(existing) };
}

// ---------------------------------------------------------------------------
// Result shaping
// ---------------------------------------------------------------------------

// Subcircuit-internal vectors look like v(xopa1656_1.n24458); top-level ones have no dot.
function isInternal(name) {
    const inner = name.replace(/^[vi]\((.*)\)$/i, '$1');
    return inner.includes('.');
}

function resolveWanted(signals, defaultSignals) {
    if (signals === 'all') return null;
    const list = Array.isArray(signals) ? signals : defaultSignals;
    if (!list || list.length === 0) return null;
    return new Set(list.map((s) => s.toLowerCase()));
}

function summarizeAnalysis(analysis, wanted, { internal, maxPoints, from, to }) {
    const base = { type: analysis.type, plotName: analysis.meta?.plotName ?? null };

    if (analysis.scalars) {
        const scalars = {};
        for (const [name, value] of Object.entries(analysis.scalars)) {
            if (wanted ? wanted.has(name.toLowerCase()) : internal || !isInternal(name)) scalars[name] = value;
        }
        return { ...base, scalars };
    }

    const sweep = analysis.sweep ? Array.from(analysis.sweep.values) : null;
    // meas results land in the plot as one-point vectors; they are reported under measurements instead
    const vectors = (analysis.vectors || []).filter((v) =>
        (!sweep || v.real.length === sweep.length)
        && (wanted ? wanted.has(v.name.toLowerCase()) : internal || !isInternal(v.name))
    );
    const indices = pickIndices(sweep?.length ?? vectors[0]?.real?.length ?? 0, maxPoints);
    const windowIdx = sweep ? windowIndices(sweep, from, to) : null;

    return {
        ...base,
        sweep: sweep ? { name: analysis.sweep.name, unit: analysis.sweep.unit, values: indices.map((i) => sweep[i]) } : null,
        points: sweep?.length ?? 0,
        missingSignals: wanted
            ? [...wanted].filter((w) => !(analysis.vectors || []).some((v) => v.name.toLowerCase() === w))
            : [],
        vectors: vectors.map((v) => {
            const out = {
                name: v.name,
                unit: v.unit ?? null,
                stats: v.complex ? complexStats(v, sweep, windowIdx) : realStats(v.real, windowIdx),
            };
            if (v.complex && v.imag) {
                out.magnitudeDb = indices.map((i) => 20 * Math.log10(Math.hypot(v.real[i], v.imag[i]) || 1e-300));
                out.phaseDeg = indices.map((i) => (Math.atan2(v.imag[i], v.real[i]) * 180) / Math.PI);
            } else {
                out.values = indices.map((i) => v.real[i]);
            }
            return out;
        }),
    };
}

function pickIndices(length, maxPoints) {
    if (!maxPoints || length <= maxPoints) return Array.from({ length }, (_, i) => i);
    const step = (length - 1) / (maxPoints - 1);
    return Array.from({ length: maxPoints }, (_, i) => Math.round(i * step));
}

function windowIndices(sweep, from, to) {
    const lo = Number.isFinite(from) ? from : -Infinity;
    const hi = Number.isFinite(to) ? to : Infinity;
    const idx = [];
    for (let i = 0; i < sweep.length; i++) if (sweep[i] >= lo && sweep[i] <= hi) idx.push(i);
    return idx;
}

function realStats(real, windowIdx) {
    const idx = windowIdx ?? Array.from({ length: real.length }, (_, i) => i);
    if (idx.length === 0) return null;
    let min = Infinity, max = -Infinity, sum = 0, sumSq = 0;
    for (const i of idx) {
        const v = real[i];
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
        sumSq += v * v;
    }
    const mean = sum / idx.length;
    return { min, max, pp: max - min, mean, rms: Math.sqrt(sumSq / idx.length), first: real[idx[0]], last: real[idx[idx.length - 1]] };
}

function complexStats(v, sweep, windowIdx) {
    const idx = windowIdx ?? Array.from({ length: v.real.length }, (_, i) => i);
    if (idx.length === 0) return null;
    let peak = -Infinity, peakAt = null, minDb = Infinity, minAt = null;
    for (const i of idx) {
        const db = 20 * Math.log10(Math.hypot(v.real[i], v.imag?.[i] ?? 0) || 1e-300);
        if (db > peak) { peak = db; peakAt = sweep?.[i] ?? i; }
        if (db < minDb) { minDb = db; minAt = sweep?.[i] ?? i; }
    }
    return { peakDb: peak, peakAt, minDb, minAt };
}

// ngspice prints .meas / meas results as "name = value ..." lines.
function parseMeasurements(stdout = '') {
    const out = {};
    for (const line of String(stdout).split('\n')) {
        const m = line.match(/^\s*([A-Za-z_][\w]*)\s*=\s*([-+]?\d[\d.]*(?:e[-+]?\d+)?)/i);
        if (m) out[m[1].toLowerCase()] = Number(m[2]);
    }
    return out;
}
