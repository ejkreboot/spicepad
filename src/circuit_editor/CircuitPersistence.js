/**
 * CircuitPersistence - Handles serialization, deserialization, file I/O,
 * localStorage save/load, and auto-save for circuit state.
 */

import { Component } from './Component.js';
import { migrateLegacyCircuit } from '../common/legacySymbolMigration.js';
import { exportKicadProject } from './KicadExporter.js';
import { exportEasyEdaProject } from './EasyEdaExporter.js';
import { createZip } from '../common/zip.js';
import { compactSubcircuits, expandSubcircuits } from './SubcircuitTable.js';

export class CircuitPersistence {
    constructor({ componentManager, wireGraph, probeManager, textManager, viewport, getSimDirectives, setSimDirectives, onUpdateSimBadge, confirmBeforeExport, lookUpFootprints, setStatus }) {
        // Optional async check before an export (e.g. stray wires); resolves false to stop
        this.confirmBeforeExport = confirmBeforeExport;
        // Fetches missing footprints before an EasyEDA export; resolves to the part numbers that failed
        this.lookUpFootprints = lookUpFootprints;
        this.setStatus = setStatus;
        this.componentManager = componentManager;
        this.wireGraph = wireGraph;
        this.probeManager = probeManager;
        this.textManager = textManager;
        this.viewport = viewport;
        this.getSimDirectives = getSimDirectives;
        this.setSimDirectives = setSimDirectives;
        this.onUpdateSimBadge = onUpdateSimBadge;
        this._autoSaveInterval = null;
    }

    setupSaveLoad(getCounters, onCountersRestored) {
        const saveBtn = document.getElementById('save-btn');
        const loadBtn = document.getElementById('load-btn');
        const fileInput = document.getElementById('file-input');

        saveBtn?.addEventListener('click', () => {
            const { componentCounter, designatorCounters } = getCounters();
            this.saveToFile(componentCounter, designatorCounters);
        });
        loadBtn?.addEventListener('click', () => fileInput?.click());
        fileInput?.addEventListener('change', (e) => this.loadFromFile(e, onCountersRestored));

        const onExport = (buttonId, exportProject) => {
            document.getElementById(buttonId)?.addEventListener('click', async () => {
                if (this.confirmBeforeExport && !(await this.confirmBeforeExport())) return;
                const { componentCounter, designatorCounters } = getCounters();
                exportProject(componentCounter, designatorCounters);
            });
        };
        onExport('export-kicad-btn', (...counters) => this.exportKicad(...counters));
        onExport('export-easyeda-btn', (...counters) => this.exportEasyEda(...counters));
    }

    serialize(componentCounter, designatorCounters) {
        // Each subcircuit definition is saved once, however many parts use it
        const { components, subcircuits } = compactSubcircuits(this.componentManager.components.map(comp => ({
            id: comp.id,
            name: comp.name,
            x: comp.x,
            y: comp.y,
            width: comp.width,
            height: comp.height,
            rotation: comp.rotation,
            pins: comp.pins,
            meta: comp.meta
        })));
        return {
            version: subcircuits ? 2 : 1,
            components,
            ...(subcircuits ? { subcircuits } : {}),
            wires: this.wireGraph.toJSON(),
            probes: this.probeManager.toJSON(),
            texts: this.textManager.toJSON(),
            simulation: this.getSimDirectives(),
            counters: {
                component: componentCounter,
                designators: Array.from(designatorCounters.entries())
            }
        };
    }

    deserialize(data) {
        // Parts saved from older built-in symbols carry their old pins and models;
        // bring them up to date (moving any wires on moved pins along)
        data = migrateLegacyCircuit(expandSubcircuits(data));

        this.componentManager.components = [];
        this.componentManager.pinNodeIdsByComponent.clear();
        this.wireGraph.clear();
        this.probeManager.clear();
        this.textManager.clear();
        this.setSimDirectives('');

        if (data.wires) {
            this.wireGraph.fromJSON(data.wires);
        }

        // Pin maps are keyed by component id, so two components sharing an id end up
        // sharing one set of nets; give any repeat a fresh id
        const usedIds = new Set();
        let maxIdSuffix = 0;
        for (const compData of data.components || []) {
            const suffix = Number(String(compData.id).match(/-(\d+)$/)?.[1]);
            if (Number.isFinite(suffix)) maxIdSuffix = Math.max(maxIdSuffix, suffix);
        }

        if (data.components) {
            for (const compData of data.components) {
                let id = compData.id;
                if (usedIds.has(id)) {
                    const base = String(id).replace(/-\d+$/, '');
                    id = `${base}-${++maxIdSuffix}`;
                }
                usedIds.add(id);
                const component = new Component({
                    id,
                    name: compData.name,
                    x: compData.x,
                    y: compData.y,
                    width: compData.width,
                    height: compData.height,
                    pins: compData.pins,
                    meta: compData.meta,
                    rotation: compData.rotation || 0
                });
                this.componentManager.components.push(component);
                this.componentManager._registerComponentPins(component);
            }
        }

        // Repair saved wiring: drop orphan nodes and join wire ends left mid-wire,
        // before probes bind to whatever sits under their tips
        this.wireGraph.cleanup();

        if (data.probes) {
            this.probeManager.fromJSON(data.probes);
        }

        if (data.texts) {
            this.textManager.fromJSON(data.texts);
        }

        let componentCounter = 1;
        let designatorCounters = new Map();
        if (data.counters) {
            componentCounter = data.counters.component || 1;
            designatorCounters = new Map(data.counters.designators || []);
        }
        // Never hand out an id that is already in use
        componentCounter = Math.max(componentCounter, maxIdSuffix + 1);

        if (data.simulation !== undefined) {
            if (Array.isArray(data.simulation)) {
                const text = data.simulation.map(d => {
                    const t = (d.text || d).trim().replace(/^\.(?=ac |tran |dc |op[ \b]|op$)/i, '');
                    return t;
                }).join('\n');
                this.setSimDirectives(text);
            } else {
                this.setSimDirectives(data.simulation);
            }
            this.onUpdateSimBadge?.();
        }

        this.viewport.render();

        return { componentCounter, designatorCounters };
    }

    async saveToFile(componentCounter, designatorCounters) {
        const data = this.serialize(componentCounter, designatorCounters);
        const json = JSON.stringify(data, null, 2);
        const suggestedName = 'circuit.spicepad';

        if (window.showSaveFilePicker) {
            try {
                const handle = await window.showSaveFilePicker({
                    suggestedName,
                    types: [{ description: 'SpicePad Circuit', accept: { 'application/json': ['.spicepad'] } }]
                });
                const writable = await handle.createWritable();
                await writable.write(json);
                await writable.close();
                return;
            } catch (e) {
                if (e.name === 'AbortError') return;
                // Fall through to fallback on unexpected errors
            }
        }

        // Fallback: prompt for filename, then trigger download
        const name = window.prompt('Save as:', suggestedName);
        if (!name) return;
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        URL.revokeObjectURL(url);
    }

    /**
     * Save the circuit as a zipped KiCad project: a folder holding the schematic,
     * its symbol library (SpicePad.kicad_sym), sym-lib-table and .kicad_pro.
     * KiCad opens the unzipped .kicad_pro; EasyEDA Pro imports the zip as it is.
     */
    async exportKicad(componentCounter, designatorCounters) {
        const data = this.serialize(componentCounter, designatorCounters);
        await this._saveProjectZip('KiCad', (title) => exportKicadProject(data, { title }));
    }

    /**
     * Save the circuit as a zipped EasyEDA Pro folder project. EasyEDA opens the
     * .eprj3 once the zip is unpacked.
     */
    async exportEasyEda(componentCounter, designatorCounters) {
        let missed = [];
        const saved = await this._saveProjectZip('EasyEDA Pro',
            (title) => exportEasyEdaProject(this.serialize(componentCounter, designatorCounters), { title }),
            async () => {
                this.setStatus?.('Looking up footprints…');
                missed = await this.lookUpFootprints?.() ?? [];
            });
        if (!saved) return;
        const notes = missed.length ? [`Could not look up the footprint of ${missed.join(', ')}: export again to retry`] : [];
        this.setStatus?.([`Exported ${saved.name}`, ...notes, ...saved.project.warnings].join('. '));
    }

    /**
     * Ask where to save, then write a project as a zip holding one folder named after it.
     * @param {string} kind - Shown to the user
     * @param {(title: string) => { projectName: string, files: Array<{ name: string, content: string }> }} exportProject
     * @param {() => Promise<void>} [prepare] - Slow work to do once the user has chosen a file
     *   (before that it could use up the click the file picker needs)
     * @returns {Promise<null | { name: string, project: Object }>} null if cancelled
     */
    async _saveProjectZip(kind, exportProject, prepare = async () => {}) {
        let project;
        const build = (fileName) => {
            project = exportProject(fileName.replace(/\.zip$/i, '') || 'circuit');
            return createZip(project.files.map(f => ({ name: `${project.projectName}/${f.name}`, content: f.content })));
        };
        const suggestedName = 'circuit.zip';

        if (window.showSaveFilePicker) {
            try {
                const handle = await window.showSaveFilePicker({
                    suggestedName,
                    types: [{ description: `${kind} project (zip)`, accept: { 'application/zip': ['.zip'] } }]
                });
                await prepare();
                const writable = await handle.createWritable();
                await writable.write(build(handle.name));
                await writable.close();
                return { name: handle.name, project };
            } catch (e) {
                if (e.name === 'AbortError') return null;
                console.error(`${kind} export via file picker failed, falling back to download:`, e);
            }
        }

        let name = window.prompt(`Export ${kind} project as:`, suggestedName);
        if (!name) return null;
        if (!/\.zip$/i.test(name)) name += '.zip';
        await prepare();
        const blob = new Blob([build(name)], { type: 'application/zip' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        URL.revokeObjectURL(url);
        return { name, project };
    }

    loadFromFile(event, onCountersRestored) {
        const file = event.target.files?.[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = (e) => {
            try {
                const data = JSON.parse(e.target.result);
                const counters = this.deserialize(data);
                onCountersRestored?.(counters);
            } catch (error) {
                console.error('Failed to load circuit:', error);
                alert('Failed to load circuit file. Please check the file format.');
            }
        };
        reader.readAsText(file);

        event.target.value = '';
    }

    saveToLocalStorage(componentCounter, designatorCounters) {
        try {
            const data = this.serialize(componentCounter, designatorCounters);
            localStorage.setItem('spicepad_circuit', JSON.stringify(data));
        } catch (error) {
            console.error('Failed to save to localStorage:', error);
        }
    }

    loadFromLocalStorage(onCountersRestored) {
        try {
            const stored = localStorage.getItem('spicepad_circuit');
            if (stored) {
                const data = JSON.parse(stored);
                const counters = this.deserialize(data);
                onCountersRestored?.(counters);
            }
        } catch (error) {
            console.error('Failed to load from localStorage:', error);
        }
    }

    /**
     * @param {Function} getCounters
     * @param {() => boolean} [isMidEdit] - True while the circuit is in a transient state
     *   that should not be saved (pasted items still following the mouse)
     */
    setupAutoSave(getCounters, isMidEdit = () => false) {
        this._autoSaveInterval = setInterval(() => {
            if (isMidEdit()) return;
            const { componentCounter, designatorCounters } = getCounters();
            this.saveToLocalStorage(componentCounter, designatorCounters);
        }, 5000);

        window.addEventListener('beforeunload', () => {
            if (isMidEdit()) return;
            const { componentCounter, designatorCounters } = getCounters();
            this.saveToLocalStorage(componentCounter, designatorCounters);
        });
    }
}
