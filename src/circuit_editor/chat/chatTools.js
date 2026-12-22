/**
 * The tools Claude can call from the chat pane, each a thin wrapper over one or
 * two window.spicepad functions (AutomationApi.js / SchematicApi.js).
 *
 * Deliberately no "run JavaScript" tool: the page holds the user's API key, and a
 * fixed, typed tool set keeps what a model (or text it reads) can do to edits of
 * the circuit and simulations.
 */

const MAX_RESULT_CHARS = 16000;
const RUN_MAX_POINTS = 1000;

const point = {
    type: 'array',
    items: { type: 'number' },
    minItems: 2,
    maxItems: 2,
    description: '[x, y] in world units (grid is 10).',
};
const endpoint = {
    anyOf: [
        { type: 'string', description: 'A pin, "<designator>.<pin id or name>", e.g. "R1.2" or "Q1.B".' },
        point,
    ],
};
const placement = {
    designator: { type: 'string', description: 'Designator, e.g. "R3". For a net flag this is the net name. Omit to auto-number.' },
    anchor: { type: 'string', description: 'Pin id or name to place at `at`. Recommended: makes wiring predictable.' },
    at: { ...point, description: '[x, y] where the anchor pin goes (or the symbol\'s top-left without anchor).' },
    rotation: { type: 'integer', enum: [0, 90, 180, 270], description: 'Clockwise degrees.' },
};

/** Tool definitions in Messages API format. Order and text are stable so the prompt cache holds. */
export const TOOL_DEFINITIONS = [
    {
        name: 'get_circuit',
        description: 'Snapshot of the open schematic: parts (designator, type, value, position), every net with its pins, unconnected pins, wiring warnings, probes, and the simulation directives. Call this before changing an existing circuit.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'list_part_types',
        description: 'Library part types: type id, kind (part / ground / net flag / subcircuit), designator prefix, default value, symbol size and pins (offsets from the unrotated symbol\'s top-left). Use search to filter (e.g. "resistor", "npn", "opamp", "ground").',
        input_schema: {
            type: 'object',
            properties: { search: { type: 'string' } },
            additionalProperties: false,
        },
    },
    {
        name: 'get_part',
        description: 'One placed part: id, type, value, position, rotation, bounds, and each pin\'s ref, world position and net.',
        input_schema: {
            type: 'object',
            properties: { part: { type: 'string', description: 'Designator or id.' } },
            required: ['part'],
            additionalProperties: false,
        },
    },
    {
        name: 'add_part',
        description: 'Place a library part, ground or net flag. Returns the part (pins with world positions) and warnings about overlaps; read them. Pins snap to the grid.',
        input_schema: {
            type: 'object',
            properties: {
                type: { type: 'string', description: 'Type id from list_part_types.' },
                value: { type: 'string', description: 'Value text, e.g. "10k", "100n", "SIN(0 1 1k)", "DC 5".' },
                ...placement,
            },
            required: ['type', 'at'],
            additionalProperties: false,
        },
    },
    {
        name: 'list_subcircuits',
        description: 'Saved subcircuits (library and ones used in this circuit) with pins, parameters and the parts using them.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'add_subcircuit',
        description: 'Place a subcircuit: a saved one by name, or a new one from a complete ".subckt NAME pins... / .ends" definition. Its pins are named after the .subckt port list.',
        input_schema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'A saved subcircuit name (list_subcircuits).' },
                definition: { type: 'string', description: 'Full .subckt ... .ends text, for a new subcircuit.' },
                params: { type: 'object', description: 'Parameter values, e.g. {"gain": "10"}.', additionalProperties: { type: 'string' } },
                ...placement,
            },
            required: ['at'],
            additionalProperties: false,
        },
    },
    {
        name: 'set_value',
        description: 'Change the value text of a placed part (not subcircuits). Returns the previous value.',
        input_schema: {
            type: 'object',
            properties: {
                part: { type: 'string', description: 'Designator.' },
                value: { type: 'string' },
            },
            required: ['part', 'value'],
            additionalProperties: false,
        },
    },
    {
        name: 'delete_part',
        description: 'Delete a part, ground or net flag. Wires touching its pins are deleted too unless keep_wires is true.',
        input_schema: {
            type: 'object',
            properties: {
                part: { type: 'string', description: 'Designator or id.' },
                keep_wires: { type: 'boolean' },
            },
            required: ['part'],
            additionalProperties: false,
        },
    },
    {
        name: 'add_wire',
        description: 'Draw a wire between pins and/or points, with right-angle corners. Ending on the middle of an existing wire makes a T junction. A wire that only passes over a pin does NOT connect to it. Returns the net joined (with its pins), junctions, crossings and warnings; read the warnings.',
        input_schema: {
            type: 'object',
            properties: {
                from: endpoint,
                to: endpoint,
                via: { type: 'array', items: point, description: 'Points to pass through, in order.' },
                route: { type: 'string', enum: ['auto', 'hv', 'vh'], description: 'Corner style between points: horizontal-then-vertical (hv) or vertical-then-horizontal (vh).' },
            },
            required: ['from', 'to'],
            additionalProperties: false,
        },
    },
    {
        name: 'list_wires',
        description: 'Every wire run (between pins, junctions and loose ends): from, to, points and net.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'delete_wire',
        description: 'Delete one wire run, given a point on it (at) or its two ends (from and to: pins or points).',
        input_schema: {
            type: 'object',
            properties: { at: point, from: endpoint, to: endpoint },
            additionalProperties: false,
        },
    },
    {
        name: 'get_connectivity',
        description: 'Each net with the pins on it, net flags and probes, unconnected pins, and warnings for pins or wire ends that touch a wire without joining it. Use after wiring to verify.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'new_circuit',
        description: 'Empty the schematic. Discards the user\'s circuit: only when they asked for a new or replacement circuit.',
        input_schema: {
            type: 'object',
            properties: { keep_simulation: { type: 'boolean', description: 'Keep the simulation directives (default true).' } },
            additionalProperties: false,
        },
    },
    {
        name: 'set_simulation',
        description: 'Replace the simulation directives that the editor\'s Run button uses. One ngspice command per line without a leading dot, e.g. "tran 10u 10m" or "ac dec 50 1 1meg"; "meas" lines and dot-directives such as ".param" also work.',
        input_schema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false,
        },
    },
    {
        name: 'get_netlist',
        description: 'The SPICE netlist the editor generates (optionally with other directives), plus net names and the signals that would be plotted.',
        input_schema: {
            type: 'object',
            properties: { sim: { type: 'string', description: 'Directives to use instead of the editor\'s.' } },
            additionalProperties: false,
        },
    },
    {
        name: 'run_simulation',
        description: 'Simulate the circuit in the background (the user\'s Results panel is not touched). Returns per-signal stats (real: min/max/pp/mean/rms/first/last; AC: peakDb/peakAt/minDb/minAt), operating-point values, parsed "meas" results, and ngspice errors. Use show_plot afterwards to show the waveforms.',
        input_schema: {
            type: 'object',
            properties: {
                sim: { type: 'string', description: 'Directives, e.g. "tran 10u 5m". Defaults to the editor\'s.' },
                signals: { type: 'array', items: { type: 'string' }, description: 'Vectors such as "v(out)", "i(V1)". Defaults to the probed signals, or every top-level vector if there are no probes.' },
                from: { type: 'number', description: 'Start of the window (s or Hz) for stats.' },
                to: { type: 'number', description: 'End of the window for stats.' },
                samples: { type: 'integer', minimum: 0, maximum: 100, description: 'Also return this many evenly spaced raw points per signal (default 0).' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'show_plot',
        description: 'Plot the last run_simulation result as an image in the chat, where the user and you both see it.',
        input_schema: {
            type: 'object',
            properties: {
                analysis: { type: 'integer', minimum: 0, description: 'Index into the run\'s analyses (default 0).' },
                signals: { type: 'array', items: { type: 'string' } },
                scale: { type: 'string', enum: ['db', 'v', 'phase'], description: 'Y scale for AC analyses.' },
                title: { type: 'string' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'show_schematic',
        description: 'A picture of the whole schematic in the chat, where the user and you both see it. Use it to check the layout (overlapping parts or labels, untidy wires) after building or rearranging, or when the user asks for a picture. For what is connected to what, use get_connectivity instead.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'run_in_editor',
        description: 'Press the editor\'s Run button so the user sees results in their Results panel (only probed signals are plotted there). Returns what ran.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
    },
];

const DEFINITIONS_BY_NAME = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));

/** Tools that change the circuit; anything else only reads it or simulates. */
export const EDITING_TOOLS = new Set([
    'add_part', 'add_subcircuit', 'set_value', 'delete_part', 'add_wire', 'delete_wire', 'new_circuit', 'set_simulation',
]);

// ---------------------------------------------------------------- validation

/**
 * Check a tool input against the tool's JSON schema (the subset used above).
 * Returns a list of problems; empty when valid.
 */
export function validateToolInput(name, input) {
    const def = DEFINITIONS_BY_NAME.get(name);
    if (!def) return [`Unknown tool ${name}.`];
    const problems = [];
    check(def.input_schema, input, 'input', problems);
    return problems;
}

function check(schema, value, path, problems) {
    if (schema.anyOf) {
        if (!schema.anyOf.some((s) => { const p = []; check(s, value, path, p); return p.length === 0; })) {
            problems.push(`${path} has the wrong form.`);
        }
        return;
    }
    const type = schema.type;
    const typeOk = {
        object: () => value && typeof value === 'object' && !Array.isArray(value),
        array: () => Array.isArray(value),
        string: () => typeof value === 'string',
        number: () => typeof value === 'number' && Number.isFinite(value),
        integer: () => Number.isInteger(value),
        boolean: () => typeof value === 'boolean',
    }[type];
    if (typeOk && !typeOk()) {
        problems.push(`${path} should be ${type === 'array' ? 'an array' : `a ${type}`}.`);
        return;
    }
    if (schema.enum && !schema.enum.includes(value)) problems.push(`${path} must be one of ${schema.enum.join(', ')}.`);
    if (type === 'integer' || type === 'number') {
        if (schema.minimum != null && value < schema.minimum) problems.push(`${path} must be at least ${schema.minimum}.`);
        if (schema.maximum != null && value > schema.maximum) problems.push(`${path} must be at most ${schema.maximum}.`);
    }
    if (type === 'array') {
        if (schema.minItems != null && value.length < schema.minItems) problems.push(`${path} needs at least ${schema.minItems} items.`);
        if (schema.maxItems != null && value.length > schema.maxItems) problems.push(`${path} allows at most ${schema.maxItems} items.`);
        if (schema.items) value.forEach((v, i) => check(schema.items, v, `${path}[${i}]`, problems));
    }
    if (type === 'object') {
        for (const key of schema.required ?? []) {
            if (value[key] === undefined) problems.push(`${path}.${key} is required.`);
        }
        for (const [key, v] of Object.entries(value)) {
            const sub = schema.properties?.[key];
            if (sub) check(sub, v, `${path}.${key}`, problems);
            else if (schema.additionalProperties === false) problems.push(`${path}.${key} is not a known field.`);
            else if (typeof schema.additionalProperties === 'object') check(schema.additionalProperties, v, `${path}.${key}`, problems);
        }
    }
}

// ---------------------------------------------------------------- execution

const toXY = (p) => (Array.isArray(p) ? { x: p[0], y: p[1] } : p);
const firstLine = (s) => String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
const tail = (s, n) => {
    const text = String(s ?? '');
    return text.length > n ? `…${text.slice(-n)}` : text;
};

function placementOptions(input) {
    const opts = {};
    if (input.designator !== undefined) opts.designator = input.designator;
    if (input.rotation !== undefined) opts.rotation = input.rotation;
    if (input.anchor !== undefined) {
        opts.anchor = input.anchor;
        opts.at = input.at;
    } else if (input.at) {
        [opts.x, opts.y] = input.at;
    }
    return opts;
}

function summarizeRun(result, samples) {
    const pick = (arr) => {
        if (!samples || !arr?.length) return undefined;
        const n = Math.min(samples, arr.length);
        const step = (arr.length - 1) / Math.max(n - 1, 1);
        return Array.from({ length: n }, (_, i) => arr[Math.round(i * step)]);
    };
    const out = {
        success: result.success,
        analyses: result.analyses.map((a, index) => {
            if (a.scalars) return { index, type: a.type, values: a.scalars };
            const sweep = a.sweep?.values ?? [];
            return {
                index,
                type: a.type,
                sweep: a.sweep ? { name: a.sweep.name, from: sweep[0], to: sweep[sweep.length - 1], points: a.points } : null,
                ...(a.missingSignals?.length ? { missingSignals: a.missingSignals } : {}),
                ...(samples ? { sweepSamples: pick(sweep) } : {}),
                signals: a.vectors.map((v) => ({
                    name: v.name,
                    stats: v.stats,
                    ...(samples ? { samples: pick(v.values ?? v.magnitudeDb) } : {}),
                })),
            };
        }),
    };
    if (Object.keys(result.measurements ?? {}).length) out.measurements = result.measurements;
    if (!result.success) {
        out.failureMessage = result.failureMessage;
        out.stderr = tail(result.log?.stderr, 2500);
        out.stdout = tail(result.log?.stdout, 1500);
    } else if (result.log?.stderr?.trim()) {
        out.warnings = tail(result.log.stderr, 1000);
    }
    return out;
}

function circuitSnapshot(api) {
    const connectivity = api.getConnectivity();
    return {
        parts: api.listComponents().map(({ designator, type, name, value, x, y, rotation }) =>
            ({ designator, type: name ?? type, value, x, y, rotation })),
        nets: connectivity.nets,
        unconnectedPins: connectivity.unconnectedPins,
        ...(connectivity.warnings ? { warnings: connectivity.warnings } : {}),
        probes: api.listProbes(),
        simulation: api.getSimulation(),
    };
}

/**
 * Run one tool. Returns { content, display: { label, image? }, isError }.
 * content is what goes back to Claude (a string or content blocks).
 * @param {object} ctx - { api: window.spicepad, state: per-chat mutable state ({ lastRun }) }
 */
export async function executeTool(name, input, ctx) {
    const { api, state } = ctx;
    const problems = validateToolInput(name, input);
    if (problems.length) {
        return {
            isError: true,
            content: `Invalid input for ${name}: ${problems.join(' ')} Input received: ${JSON.stringify(input).slice(0, 2000)}`,
            display: { label: `${name}: invalid input` },
        };
    }
    try {
        const { result, label, content } = await runTool(name, input, api, state);
        return {
            isError: false,
            content: content ?? truncate(JSON.stringify(result ?? { ok: true })),
            display: { label, ...(result?.__image ? { image: result.__image } : {}) },
            result,
        };
    } catch (error) {
        return {
            isError: true,
            content: String(error?.message || error),
            display: { label: `${describeAttempt(name, input)} failed` },
        };
    }
}

function truncate(text) {
    if (text.length <= MAX_RESULT_CHARS) return text;
    return `${text.slice(0, MAX_RESULT_CHARS)}… [truncated ${text.length - MAX_RESULT_CHARS} characters; ask for less, e.g. a narrower search]`;
}

/** A short present-tense description used while a tool is pending or when it fails. */
export function describeAttempt(name, input = {}) {
    switch (name) {
        case 'get_circuit': return 'Reading the circuit';
        case 'list_part_types': return input.search ? `Searching parts for “${input.search}”` : 'Listing part types';
        case 'get_part': return `Inspecting ${input.part ?? 'a part'}`;
        case 'add_part': return `Adding ${input.designator ?? input.type ?? 'a part'}`;
        case 'list_subcircuits': return 'Listing subcircuits';
        case 'add_subcircuit': return `Adding subcircuit ${input.designator ?? input.name ?? ''}`.trim();
        case 'set_value': return `Setting ${input.part ?? 'a value'}`;
        case 'delete_part': return `Deleting ${input.part ?? 'a part'}`;
        case 'add_wire': return 'Drawing a wire';
        case 'list_wires': return 'Listing wires';
        case 'delete_wire': return 'Deleting a wire';
        case 'get_connectivity': return 'Checking connections';
        case 'new_circuit': return 'Clearing the schematic';
        case 'set_simulation': return 'Setting the simulation';
        case 'get_netlist': return 'Reading the netlist';
        case 'run_simulation': return 'Simulating';
        case 'show_plot': return 'Plotting';
        case 'show_schematic': return 'Drawing the schematic';
        case 'run_in_editor': return 'Running the editor simulation';
        default: return name;
    }
}

const pinText = (p) => (Array.isArray(p) ? `(${p[0]}, ${p[1]})` : String(p));

async function runTool(name, input, api, state) {
    switch (name) {
        case 'get_circuit': {
            const result = circuitSnapshot(api);
            return { result, label: `Read the circuit (${result.parts.length} parts)` };
        }
        case 'list_part_types': {
            const result = api.listPartTypes({ search: input.search });
            return { result, label: input.search ? `Searched parts for “${input.search}” (${result.length})` : `Listed ${result.length} part types` };
        }
        case 'get_part': {
            const result = api.getPart(input.part);
            return { result, label: `Inspected ${result.designator}` };
        }
        case 'add_part': {
            const opts = { type: input.type, ...placementOptions(input) };
            if (input.value !== undefined) opts.value = input.value;
            const result = api.addPart(opts);
            const value = result.value ? ` ${result.value}` : '';
            return { result, label: `Added ${result.designator}${value}` };
        }
        case 'list_subcircuits': {
            const result = api.listSubcircuits();
            return { result, label: `Listed ${result.length} subcircuits` };
        }
        case 'add_subcircuit': {
            const opts = placementOptions(input);
            if (input.name !== undefined) opts.name = input.name;
            if (input.definition !== undefined) opts.definition = input.definition;
            if (input.params !== undefined) opts.params = input.params;
            const result = api.addSubcircuit(opts);
            return { result, label: `Added ${result.designator} (${result.subcircuit ?? 'subcircuit'})` };
        }
        case 'set_value': {
            const result = api.setValue(input.part, input.value);
            return { result, label: `${result.designator}: ${result.previous ?? '—'} → ${result.value}` };
        }
        case 'delete_part': {
            const result = api.deletePart(input.part, { keepWires: Boolean(input.keep_wires) });
            return { result, label: `Deleted ${result.deleted}` };
        }
        case 'add_wire': {
            const opts = { from: toXY(input.from), to: toXY(input.to) };
            if (input.via) opts.via = input.via.map(toXY);
            if (input.route) opts.route = input.route;
            const result = api.addWire(opts);
            return { result, label: `Wired ${pinText(input.from)} → ${pinText(input.to)}` };
        }
        case 'list_wires': {
            const result = api.listWires();
            return { result, label: `Listed ${result.length} wires` };
        }
        case 'delete_wire': {
            let target;
            if (input.at) target = toXY(input.at);
            else if (input.from !== undefined && input.to !== undefined) target = { from: toXY(input.from), to: toXY(input.to) };
            else throw new Error('Give at (a point on the wire) or both from and to.');
            const result = api.deleteWire(target);
            return { result, label: 'Deleted a wire' };
        }
        case 'get_connectivity': {
            const result = api.getConnectivity();
            const loose = result.unconnectedPins.length;
            const warn = result.warnings?.length ?? 0;
            const issues = loose || warn
                ? ` — ${[loose && `${loose} unconnected`, warn && `${warn} warnings`].filter(Boolean).join(', ')}`
                : ' — all connected';
            return { result, label: `Checked ${result.nets.length} nets${issues}` };
        }
        case 'new_circuit': {
            const result = api.newCircuit({ keepSimulation: input.keep_simulation ?? true });
            return { result, label: 'Cleared the schematic' };
        }
        case 'set_simulation': {
            api.setSimulation(input.text);
            return { result: { simulation: api.getSimulation() }, label: `Simulation: ${firstLine(input.text) || '(empty)'}` };
        }
        case 'get_netlist': {
            const result = api.getNetlist({ sim: input.sim });
            return { result, label: 'Read the netlist' };
        }
        case 'run_simulation': {
            const opts = { maxPoints: RUN_MAX_POINTS };
            if (input.sim !== undefined) opts.sim = input.sim;
            if (input.signals?.length) opts.signals = input.signals;
            if (input.from !== undefined) opts.from = input.from;
            if (input.to !== undefined) opts.to = input.to;
            if (!opts.signals && api.listProbes().length === 0) opts.signals = 'all';
            const run = await api.run(opts);
            state.lastRun = run;
            const result = summarizeRun(run, input.samples ?? 0);
            const what = firstLine(input.sim ?? api.getSimulation()) || 'op';
            return { result, label: run.success ? `Simulated: ${what}` : `Simulation failed: ${what}` };
        }
        case 'show_plot': {
            if (!state.lastRun) throw new Error('Nothing to plot yet: call run_simulation first.');
            const shot = await api.plotImage(state.lastRun, {
                analysis: input.analysis ?? 0,
                signals: input.signals,
                scale: input.scale,
                title: input.title,
                width: 720,
                height: 380,
            });
            const data = shot.image.replace(/^data:image\/png;base64,/, '');
            return {
                result: { __image: shot.image },
                label: `Plotted ${shot.title}`,
                content: [
                    { type: 'text', text: 'The plot below is now shown to the user in the chat.' },
                    { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
                ],
            };
        }
        case 'show_schematic': {
            const shot = await api.exportSchematic({ scale: 2, maxSize: 1500 });
            return {
                result: { __image: shot.image },
                label: 'Schematic',
                content: [
                    { type: 'text', text: 'The schematic below is now shown to the user in the chat.' },
                    {
                        type: 'image',
                        source: { type: 'base64', media_type: 'image/png', data: shot.image.replace(/^data:image\/png;base64,/, '') },
                    },
                ],
            };
        }
        case 'run_in_editor': {
            const runs = await api.runEditor();
            const result = runs.map(({ label, analysisType, success, failureMessage, signals }) =>
                ({ label, analysisType, success, failureMessage, signals }));
            const ok = result.every((r) => r.success);
            return { result, label: ok ? 'Ran the editor simulation' : 'Editor simulation failed' };
        }
        default:
            throw new Error(`Unknown tool ${name}.`);
    }
}
