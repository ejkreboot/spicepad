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
 */
import { SimulationRuntimeManager } from './SimulationRuntime.js';

const API_VERSION = 1;
const DEFAULT_MAX_POINTS = 2000;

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
                    'saveCircuit()': 'The circuit as the same JSON the Save button writes.',
                    'loadCircuit(json)': 'Replace the circuit with a saved JSON object or string.',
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

        saveCircuit() {
            return app.persistence.serialize(app._componentCounter, app._designatorCounters);
        },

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
