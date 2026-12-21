/**
 * ClipboardManager - Copy, cut, paste and duplicate for schematic items.
 *
 * Copies the selection (components, including subcircuit instances, wire segments,
 * text labels and probes) as a self-contained snapshot. Pasted items arrive attached
 * to the mouse: they follow it until a click drops them, where they connect to
 * whatever they land on, like a moved selection. Escape cancels the paste.
 *
 * The snapshot is kept in memory and also written to the system clipboard as JSON
 * text, so it survives a reload and can be pasted into another SpicePad window.
 */

import { Component } from './Component.js';

const CLIPBOARD_FORMAT = 'spicepad-clipboard';
const CLIPBOARD_VERSION = 1;

export class ClipboardManager {
    /**
     * @param {Object} app - The circuit editor app (main.js); must be created after
     *   every other canvas mouse handler is installed
     */
    constructor(app) {
        this.app = app;
        this._clipboard = null;
        this._placing = false;
        this._swallowMouseUp = false;
        this._swallowClick = false;
        this._awaitingPasteEvent = false;
        this._setupMouseHandlers();
        this._setupPasteEvent();
    }

    /** Whether pasted items are following the mouse, waiting for a click */
    get isPlacing() {
        return this._placing;
    }

    hasClipboard() {
        return Boolean(this._clipboard);
    }

    // ==================== Copy / cut ====================

    /**
     * Copy the selection, or the component under the mouse when nothing is selected
     * @returns {number} Number of items copied
     */
    copy() {
        const payload = this._buildPayload();
        if (!payload) {
            this.app._setStatus('Nothing selected to copy');
            return 0;
        }
        this._clipboard = payload;
        this._writeSystemClipboard(payload);
        const count = this._countItems(payload);
        this.app._setStatus(`Copied ${count} item${count === 1 ? '' : 's'}`);
        return count;
    }

    /** Copy the selection, then delete it (one undo step for the delete) */
    cut() {
        if (!this.app.selectionManager.hasSelection()) {
            this.app._setStatus('Nothing selected to cut');
            return 0;
        }
        const count = this.copy();
        if (count) {
            this.app._deleteSelected();
            this.app._setStatus(`Cut ${count} item${count === 1 ? '' : 's'}`);
        }
        return count;
    }

    // ==================== Paste / duplicate ====================

    /**
     * Paste the clipboard; the pasted items follow the mouse until a click
     * @param {Object} [payload] - Snapshot to paste; defaults to the clipboard
     * @returns {boolean} True if anything was pasted
     */
    paste(payload = this._clipboard) {
        if (!payload || this._countItems(payload) === 0) {
            this.app._setStatus('Nothing to paste');
            return false;
        }
        if (this._placing) this.commitPlacement();
        this._insert(payload);
        return true;
    }

    /** Copy the selection and paste it straight away, leaving the clipboard alone */
    duplicate() {
        const payload = this._buildPayload();
        if (!payload) {
            this.app._setStatus('Nothing selected to duplicate');
            return false;
        }
        return this.paste(payload);
    }

    /** Drop pasted items where they are now */
    commitPlacement(world) {
        if (!this._placing) return;
        const app = this.app;
        this._placing = false;
        app.selectionManager.finishFloatingMove(world);
        app._endEdit('Paste');
        app._setStatus('Ready');
        app.viewport.render();
    }

    /** Remove pasted items that have not been dropped yet */
    cancelPlacement() {
        if (!this._placing) return;
        const app = this.app;
        this._placing = false;
        app.selectionManager.cancelFloatingMove();
        const stateBefore = app._pendingEditState;
        app._pendingEditState = null;
        if (stateBefore) {
            const counters = app.persistence.deserialize(stateBefore);
            app._componentCounter = counters.componentCounter;
            app._designatorCounters = counters.designatorCounters;
        }
        app.selectionManager.clearSelection();
        app._setStatus('Paste cancelled');
        app.viewport.render();
    }

    // ==================== Snapshot ====================

    _buildPayload() {
        const app = this.app;
        const sel = app.selectionManager;
        const cm = app.componentManager;
        const wg = app.wireGraph;

        let componentIds = new Set(sel.selectedComponentIds);
        const segmentIds = new Set(sel.selectedSegmentIds);
        const textIds = new Set(app.textManager.selectedTextIds);
        const probeIds = new Set(app.probeManager.selectedProbeIds);

        if (componentIds.size + segmentIds.size + textIds.size + probeIds.size === 0) {
            // Nothing selected: take the part under the mouse, if any
            if (!app.viewport.showCrosshair) return null;
            const mouse = app.viewport.getMouseWorld();
            const hit = cm.getComponentAt(mouse.x, mouse.y);
            if (!hit) return null;
            componentIds = new Set([hit.id]);
        }

        // Deep copies, so later edits to the circuit can't change what was copied
        const clone = (value) => JSON.parse(JSON.stringify(value));

        const components = cm.components
            .filter(c => componentIds.has(c.id))
            .map(c => clone({
                id: c.id,
                name: c.name,
                x: c.x,
                y: c.y,
                width: c.width,
                height: c.height,
                rotation: c.rotation,
                pins: c.pins,
                meta: c.meta
            }));

        // Wire ends on a copied part's pin are recorded as that pin, so the pasted
        // wire meets the pasted part; any other end becomes a plain wire end
        const nodes = new Map();
        const segments = [];
        const addNode = (node) => {
            if (nodes.has(node.id)) return;
            const onCopiedPin = node.isComponentPin && componentIds.has(node.componentId);
            nodes.set(node.id, {
                id: node.id,
                x: node.x,
                y: node.y,
                isBend: Boolean(node.isBend),
                pin: onCopiedPin ? { componentId: node.componentId, pinId: node.pinId } : null
            });
        };
        for (const segmentId of segmentIds) {
            const segment = wg.getSegment(segmentId);
            if (!segment) continue;
            const n1 = wg.getNode(segment.nodeId1);
            const n2 = wg.getNode(segment.nodeId2);
            if (!n1 || !n2) continue;
            addNode(n1);
            addNode(n2);
            segments.push([n1.id, n2.id]);
        }

        const texts = app.textManager.texts
            .filter(t => textIds.has(t.id))
            .map(t => clone(t));
        const probes = app.probeManager.probes
            .filter(p => probeIds.has(p.id))
            .map(p => ({ x: p.x, y: p.y, label: p.label, rotation: p.rotation, type: p.type }));

        const payload = {
            format: CLIPBOARD_FORMAT,
            version: CLIPBOARD_VERSION,
            components,
            wires: { nodes: Array.from(nodes.values()), segments },
            texts,
            probes
        };
        if (this._countItems(payload) === 0) return null;
        payload.anchor = this._anchorFor(payload);
        return payload;
    }

    _countItems(payload) {
        return (payload.components?.length ?? 0) +
            (payload.wires?.segments?.length ?? 0) +
            (payload.texts?.length ?? 0) +
            (payload.probes?.length ?? 0);
    }

    /** Grid point at the middle of the copied items; it lands under the mouse on paste */
    _anchorFor(payload) {
        const app = this.app;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        const add = (x, y, w = 0, h = 0) => {
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x + w);
            maxY = Math.max(maxY, y + h);
        };
        for (const data of payload.components) {
            const b = new Component(data).getBounds();
            add(b.x, b.y, b.width, b.height);
        }
        for (const node of payload.wires.nodes) add(node.x, node.y);
        for (const text of payload.texts) {
            const b = app.textManager.getTextBounds(text);
            if (b) add(b.x, b.y, b.width, b.height);
            else add(text.x, text.y);
        }
        for (const probe of payload.probes) add(probe.x, probe.y);
        return app.viewport.snapToGrid((minX + maxX) / 2, (minY + maxY) / 2);
    }

    // ==================== Insertion ====================

    _insert(payload) {
        const app = this.app;
        const cm = app.componentManager;
        const wg = app.wireGraph;
        const grid = app.viewport.gridSize || 10;

        app.wireEditor.finishDrawing();
        app.textEditor.finishEditing?.();
        app._clearSelection();
        app._setTool('select');
        app._updateToolButtons('select');

        // Put the copy's middle under the mouse, or just beside the original when the
        // mouse is off the canvas (it jumps to the mouse once that comes back)
        const anchor = payload.anchor ?? this._anchorFor(payload);
        const target = app.viewport.showCrosshair
            ? app.viewport.snapToGrid(app.viewport.getMouseWorld().x, app.viewport.getMouseWorld().y)
            : { x: anchor.x + 2 * grid, y: anchor.y + 2 * grid };
        const dx = target.x - anchor.x;
        const dy = target.y - anchor.y;

        // Autosave pauses while pasted items float, so store the circuit as it is now
        app._saveToLocalStorage();
        app._beginEdit();

        // Components: fresh ids and, for numbered parts, fresh designators (R1 -> R4).
        // Net flags and grounds keep their names, so a copy joins the same net.
        const newComponentIds = new Set();
        const pinNodesByOldComponent = new Map();
        for (const data of payload.components) {
            const meta = JSON.parse(JSON.stringify(data.meta ?? {}));
            const definition = meta.definition ?? {};
            const template = definition.designator
                || (definition.componentType === 'subcircuit' ? { prefix: 'X', autoIncrement: true } : null);
            if (!meta.isNetFlag && !meta.isGround && template?.autoIncrement) {
                meta.designatorText = app._nextDesignator(template);
            }

            const base = meta.definitionId || String(data.id).replace(/-\d+$/, '') || 'component';
            let id = `${base}-${app._componentCounter++}`;
            while (cm.components.some(c => c.id === id)) {
                id = `${base}-${app._componentCounter++}`;
            }

            const component = new Component({
                id,
                name: data.name,
                x: data.x + dx,
                y: data.y + dy,
                width: data.width,
                height: data.height,
                rotation: data.rotation || 0,
                pins: JSON.parse(JSON.stringify(data.pins ?? [])),
                meta
            });
            pinNodesByOldComponent.set(data.id, cm.addComponentDetached(component));
            newComponentIds.add(id);
        }

        // Wires: new nodes everywhere (never joined to what is under them yet)
        const nodeIdMap = new Map();
        for (const node of payload.wires.nodes) {
            const pinNodeId = node.pin
                ? pinNodesByOldComponent.get(node.pin.componentId)?.get(node.pin.pinId)
                : null;
            if (pinNodeId) {
                nodeIdMap.set(node.id, pinNodeId);
                continue;
            }
            const id = wg.addNode(node.x + dx, node.y + dy, { merge: false });
            if (node.isBend) wg.getNode(id).isBend = true;
            nodeIdMap.set(node.id, id);
        }
        const newSegmentIds = new Set();
        for (const [oldId1, oldId2] of payload.wires.segments) {
            const id1 = nodeIdMap.get(oldId1);
            const id2 = nodeIdMap.get(oldId2);
            if (!id1 || !id2 || id1 === id2) continue;
            const segmentId = wg.addSegment(id1, id2);
            newSegmentIds.add(segmentId ?? wg._makeSegmentId(id1, id2));
        }

        const newTextIds = new Set();
        for (const text of payload.texts) {
            const id = `text_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
            app.textManager.addText({ ...text, id, x: text.x + dx, y: text.y + dy });
            newTextIds.add(id);
        }

        // Probe labels name plot traces, so each copy gets an unused one (Vout -> Vout2)
        const newProbeIds = new Set();
        for (const data of payload.probes) {
            const label = this._uniqueProbeLabel(data.label);
            const probe = app.probeManager.addProbe(data.x + dx, data.y + dy, label, data.rotation || 0);
            probe.type = data.type || 'voltage';
            newProbeIds.add(probe.id);
        }

        // Select what was pasted and let it follow the mouse
        const sel = app.selectionManager;
        sel.selectedComponentIds = newComponentIds;
        sel.selectedSegmentIds = newSegmentIds;
        app.textManager.selectedTextIds = newTextIds;
        app.probeManager.selectedProbeIds = newProbeIds;
        sel._applySelectionToManagers();
        sel.beginFloatingMove(target);
        this._placing = true;

        const count = newComponentIds.size + newSegmentIds.size + newTextIds.size + newProbeIds.size;
        app._setStatus(`Pasting ${count} item${count === 1 ? '' : 's'}: click to place, Esc to cancel`);
        app.viewport.render();
    }

    _uniqueProbeLabel(label) {
        const pm = this.app.probeManager;
        const original = label || 'Probe';
        if (!pm.probes.some(p => p.label === original)) return original;
        const base = original.replace(/\d+$/, '') || 'Probe';
        let n = 2;
        while (!pm.isProbeLabelUnique(`${base}${n}`)) n++;
        return `${base}${n}`;
    }

    // ==================== System clipboard ====================

    _writeSystemClipboard(payload) {
        try {
            const text = JSON.stringify(payload);
            navigator.clipboard?.writeText(text).catch(() => {
                // Not allowed here (e.g. no focus); the in-memory copy still works
            });
        } catch {
            // Ignore: the in-memory copy still works
        }
    }

    _parsePayload(text) {
        if (!text || !text.trimStart().startsWith('{')) return null;
        try {
            const data = JSON.parse(text);
            if (data?.format !== CLIPBOARD_FORMAT) return null;
            data.components = Array.isArray(data.components) ? data.components : [];
            data.wires = {
                nodes: Array.isArray(data.wires?.nodes) ? data.wires.nodes : [],
                segments: Array.isArray(data.wires?.segments) ? data.wires.segments : []
            };
            data.texts = Array.isArray(data.texts) ? data.texts : [];
            data.probes = Array.isArray(data.probes) ? data.probes : [];
            return data;
        } catch {
            return null;
        }
    }

    /**
     * Called on Cmd/Ctrl+V. The browser then fires a paste event carrying the system
     * clipboard; where it doesn't (outside an editable field some browsers skip it),
     * fall back to the in-memory copy.
     */
    requestPaste() {
        this._awaitingPasteEvent = true;
        setTimeout(() => {
            if (!this._awaitingPasteEvent) return;
            this._awaitingPasteEvent = false;
            this.paste();
        }, 80);
    }

    _setupPasteEvent() {
        document.addEventListener('paste', (event) => {
            const target = event.target;
            const isFormField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName) || target?.isContentEditable;
            // assistantBusy: Claude is editing from the chat pane (ChatPane.js)
            if (isFormField || this.app._isModalOpen() || this.app.assistantBusy) return;
            const wasAwaiting = this._awaitingPasteEvent;
            this._awaitingPasteEvent = false;
            const payload = this._parsePayload(event.clipboardData?.getData('text/plain'));
            if (payload) {
                event.preventDefault();
                this._clipboard = payload;
                this.paste(payload);
            } else if (wasAwaiting) {
                // The system clipboard holds something else; paste our own last copy
                this.paste();
            }
        });
    }

    // ==================== Mouse while placing ====================

    _setupMouseHandlers() {
        const viewport = this.app.viewport;

        // Installed last, so these run before every other handler and can keep the
        // placing click away from them
        const originalOnMouseDown = viewport.onMouseDown;
        viewport.onMouseDown = (worldX, worldY, event) => {
            if (this._placing) {
                if (event.button === 0) {
                    this.commitPlacement({ x: worldX, y: worldY });
                    this._swallowMouseUp = true;
                    this._swallowClick = true;
                }
                return;
            }
            originalOnMouseDown?.(worldX, worldY, event);
        };

        const originalOnMouseMove = viewport.onMouseMove;
        viewport.onMouseMove = (worldX, worldY, event) => {
            if (this._placing) {
                this.app.selectionManager.updateFloatingMove({ x: worldX, y: worldY });
                return;
            }
            originalOnMouseMove?.(worldX, worldY, event);
        };

        const originalOnMouseUp = viewport.onMouseUp;
        viewport.onMouseUp = (worldX, worldY, event) => {
            if (this._placing) return;
            if (this._swallowMouseUp) {
                this._swallowMouseUp = false;
                return;
            }
            originalOnMouseUp?.(worldX, worldY, event);
        };

        const originalOnClick = viewport.onClick;
        viewport.onClick = (worldX, worldY, event) => {
            if (this._placing) return;
            if (this._swallowClick) {
                this._swallowClick = false;
                return;
            }
            originalOnClick?.(worldX, worldY, event);
        };
    }
}
