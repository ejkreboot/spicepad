/**
 * SelectionManager - Marquee selection and group dragging for components, wires,
 * text labels and probes.
 *
 * Component and wire selection lives here; text and probe selection lives in their
 * managers (a click on one selects it there), and this class reads and writes it so
 * a marquee picks them up and group moves and deletes take them along.
 */

export class SelectionManager {
    constructor({ viewport, wireGraph, componentManager, wireEditor, isSelectionEnabled, onGroupDragStart, onGroupDragComplete }) {
        this.viewport = viewport;
        this.wireGraph = wireGraph;
        this.componentManager = componentManager;
        this.wireEditor = wireEditor;
        this.isSelectionEnabled = isSelectionEnabled || (() => !this.wireEditor.isActive);
        this.onGroupDragStart = onGroupDragStart;
        this.onGroupDragComplete = onGroupDragComplete;

        this.selectedComponentIds = new Set();
        this.selectedSegmentIds = new Set();

        // Set by attachAnnotations once the text and probe managers exist
        this.textManager = null;
        this.probeManager = null;

        this.isMarqueeActive = false;
        this.marqueeStart = null;
        this.marqueeEnd = null;
        this._marqueeDragging = false;

        this.groupDrag = null;

        this._setupEventHandlers();
        this._setupRenderHook();
    }

    /**
     * Include text labels and probes in marquee selection, group moves and deletes
     * @param {import('./TextManager.js').TextManager} textManager
     * @param {import('./ProbeManager.js').ProbeManager} probeManager
     */
    attachAnnotations(textManager, probeManager) {
        this.textManager = textManager;
        this.probeManager = probeManager;
    }

    clearSelection() {
        this.selectedComponentIds.clear();
        this.selectedSegmentIds.clear();
        this.textManager?.selectedTextIds.clear();
        this.probeManager?.selectedProbeIds.clear();
        this._applySelectionToManagers();
    }

    /** Number of selected items of every kind */
    selectionCount() {
        return this.selectedComponentIds.size +
            this.selectedSegmentIds.size +
            (this.textManager?.selectedTextIds.size ?? 0) +
            (this.probeManager?.selectedProbeIds.size ?? 0);
    }

    hasSelection() {
        return this.selectionCount() > 0;
    }

    /**
     * Whether pressing on this text or probe should move the whole selection rather
     * than just the one item
     * @param {'text' | 'probe'} kind
     * @param {string} id
     */
    isInGroupSelection(kind, id) {
        const selected = kind === 'text' ? this.textManager?.selectedTextIds : this.probeManager?.selectedProbeIds;
        return Boolean(selected?.has(id)) && this.selectionCount() > 1;
    }

    /**
     * Delete everything selected: components, wire segments, text labels and probes
     * @returns {boolean} True if anything was deleted
     */
    deleteSelected() {
        const hadSelection = this.hasSelection();

        for (const textId of Array.from(this.textManager?.selectedTextIds ?? [])) {
            this.textManager.removeText(textId);
        }
        for (const probeId of Array.from(this.probeManager?.selectedProbeIds ?? [])) {
            this.probeManager.removeProbe(probeId);
        }
        
        // Delete selected components
        for (const componentId of this.selectedComponentIds) {
            this.componentManager.removeComponent(componentId);
        }
        
        // Delete selected wire segments
        for (const segmentId of this.selectedSegmentIds) {
            const segment = this.wireGraph.getSegment(segmentId);
            if (segment) {
                this.wireGraph.removeSegment(segment.nodeId1, segment.nodeId2);
            }
        }
        
        // Clean up orphaned nodes
        this.wireGraph.cleanup();
        
        // Clear the selection
        this.clearSelection();
        
        return hadSelection;
    }

    _applySelectionToManagers() {
        this.componentManager.setSelectedComponents(this.selectedComponentIds);
        this.wireEditor.setSelectedSegments(this.selectedSegmentIds);
        this.viewport.render();
    }

    _setupEventHandlers() {
        const originalOnMouseDown = this.viewport.onMouseDown;
        const originalOnMouseMove = this.viewport.onMouseMove;
        const originalOnMouseUp = this.viewport.onMouseUp;

        this.viewport.onMouseDown = (worldX, worldY, event) => {
            if (this._onMouseDown(worldX, worldY, event)) {
                event.__selectionHandled = true;
                event.__componentHandled = true;
            }
            originalOnMouseDown?.(worldX, worldY, event);
        };

        this.viewport.onMouseMove = (worldX, worldY, event) => {
            if (this._onMouseMove(worldX, worldY, event)) {
                event.__selectionHandled = true;
                event.__componentHandled = true;
            }
            originalOnMouseMove?.(worldX, worldY, event);
        };

        this.viewport.onMouseUp = (worldX, worldY, event) => {
            if (this._onMouseUp(worldX, worldY, event)) {
                event.__selectionHandled = true;
                event.__componentHandled = true;
            }
            originalOnMouseUp?.(worldX, worldY, event);
        };
    }

    _onMouseDown(worldX, worldY, event) {
        if (!this._enabled()) return false;
        if (event.button !== 0) return false;
        if (event.shiftKey) return false;

        const snapped = this.viewport.snapToGrid(worldX, worldY);
        const labelHit = this.componentManager.findLabelHit ? this.componentManager.findLabelHit(snapped.x, snapped.y) : null;
        if (labelHit) {
            return false; // Let component manager handle label dragging
        }
        const hitComponent = this.componentManager.getComponentAt(snapped.x, snapped.y);
        const hitSegment = this.wireGraph.getSegmentAt(snapped.x, snapped.y, this.wireEditor.segmentHitTolerance ?? 5);

        if (this.hasSelection()) {
            const hitSelectedComponent = hitComponent && this.selectedComponentIds.has(hitComponent.id);
            const hitSelectedSegment = hitSegment && this.selectedSegmentIds.has(hitSegment.segment.id);
            // The text and probe managers pass presses on group-selected items through to here
            const hitText = this.textManager?.getTextAt(worldX, worldY);
            const hitProbe = this.probeManager?.getProbeAt(snapped.x, snapped.y);
            const hitSelectedText = hitText && this.textManager.selectedTextIds.has(hitText.id);
            const hitSelectedProbe = hitProbe && this.probeManager.selectedProbeIds.has(hitProbe.id);
            if (hitSelectedComponent || hitSelectedSegment || hitSelectedText || hitSelectedProbe) {
                this._beginGroupDrag(snapped);
                return true;
            }
        }

        // If we clicked on an existing item but it is not part of the current selection, let existing handlers manage it.
        if (hitComponent || hitSegment) {
            return false;
        }

        // Start marquee selection from empty space.
        this.isMarqueeActive = true;
        this._marqueeDragging = false;
        this.marqueeStart = snapped;
        this.marqueeEnd = snapped;
        return true;
    }

    _onMouseMove(worldX, worldY, event) {
        if (!this._enabled()) return false;
        const snapped = this.viewport.snapToGrid(worldX, worldY);

        if (this.groupDrag) {
            this._updateGroupDrag(snapped);
            this.viewport.render();
            return true;
        }

        if (this.isMarqueeActive && this.marqueeStart) {
            const dx = snapped.x - this.marqueeStart.x;
            const dy = snapped.y - this.marqueeStart.y;
            const dist = Math.hypot(dx, dy);
            const threshold = 3 / this.viewport.zoom;
            if (dist > threshold) {
                this._marqueeDragging = true;
            }
            this.marqueeEnd = snapped;
            this.viewport.render();
            return true;
        }

        return false;
    }

    _onMouseUp(worldX, worldY, event) {
        if (!this._enabled()) return false;
        const snapped = this.viewport.snapToGrid(worldX, worldY);

        if (this.groupDrag) {
            this._updateGroupDrag(snapped);
            this._finishGroupDrag();
            this.viewport.render();
            return true;
        }

        if (this.isMarqueeActive) {
            this.marqueeEnd = snapped;
            if (this._marqueeDragging) {
                this._finalizeMarqueeSelection();
            } else {
                this.clearSelection();
            }
            this.isMarqueeActive = false;
            this.marqueeStart = null;
            this.marqueeEnd = null;
            this._marqueeDragging = false;
            this.viewport.render();
            return true;
        }

        return false;
    }

    /**
     * Move the current selection with the mouse, without a button held, until
     * finishFloatingMove or cancelFloatingMove. Used to place pasted items.
     * Records no undo step of its own; the caller does.
     * @param {{x: number, y: number}} startWorld - Snapped point the selection moves relative to
     */
    beginFloatingMove(startWorld) {
        this._beginGroupDrag(startWorld, { notify: false });
        // Pasted items are wired only to each other, so they move as one rigid piece:
        // no rerouting of wires part by part, which would add bends and rename segments
        this.groupDrag.rigid = true;
    }

    /** @param {{x: number, y: number}} world - Mouse position (snapped here) */
    updateFloatingMove(world) {
        if (!this.groupDrag) return;
        this._updateGroupDrag(this.viewport.snapToGrid(world.x, world.y));
        this.viewport.render();
    }

    /**
     * Drop the floating selection, connecting it to whatever it lands on
     * @param {{x: number, y: number}} [world] - Final mouse position; omit to drop where it is
     */
    finishFloatingMove(world) {
        if (!this.groupDrag) return;
        if (world) this._updateGroupDrag(this.viewport.snapToGrid(world.x, world.y));
        this._finishGroupDrag({ notify: false });
        this.viewport.render();
    }

    /** Stop following the mouse without connecting anything (the caller restores state) */
    cancelFloatingMove() {
        this.groupDrag = null;
    }

    isFloatingMoveActive() {
        return Boolean(this.groupDrag);
    }

    _beginGroupDrag(startWorld, { notify = true } = {}) {
        if (notify) this.onGroupDragStart?.();
        const wireState = this._captureWireState();
        const componentPositions = new Map();
        for (const component of this.componentManager.components) {
            if (this.selectedComponentIds.has(component.id)) {
                componentPositions.set(component.id, { x: component.x, y: component.y });
            }
        }

        const { movedNodeIds, nodeStartPositions } = this._collectMovableNodes();

        const textPositions = new Map();
        for (const text of this.textManager?.texts ?? []) {
            if (this.textManager.selectedTextIds.has(text.id)) {
                textPositions.set(text.id, { x: text.x, y: text.y });
            }
        }
        const probePositions = new Map();
        for (const probe of this.probeManager?.probes ?? []) {
            if (this.probeManager.selectedProbeIds.has(probe.id)) {
                probePositions.set(probe.id, { x: probe.x, y: probe.y });
            }
        }

        this.groupDrag = {
            startWorld,
            wireState,
            componentPositions,
            movedNodeIds,
            nodeStartPositions,
            textPositions,
            probePositions
        };
    }

    _updateGroupDrag(currentWorld) {
        if (!this.groupDrag) return;
        this._restoreWireState(this.groupDrag.wireState);

        const dx = currentWorld.x - this.groupDrag.startWorld.x;
        const dy = currentWorld.y - this.groupDrag.startWorld.y;

        this._applyComponentDelta(dx, dy);
        this._applyWireDelta(dx, dy);
        if (!this.groupDrag.rigid) this._fixDiagonalSegments(this.groupDrag.movedNodeIds);
        this._applyAnnotationDelta(dx, dy);
    }

    _finishGroupDrag({ notify = true } = {}) {
        if (!this.groupDrag) return;
        for (const componentId of this.groupDrag.componentPositions.keys()) {
            const component = this.componentManager.components.find(c => c.id === componentId);
            if (component) this.componentManager.connectPinsToWires(component);
        }
        this.wireGraph.cleanup();
        // Probe tips now sit on the moved wires (or wherever they were dropped)
        this.probeManager?.refreshConnections();
        this.groupDrag = null;
        if (notify) this.onGroupDragComplete?.();
    }

    _applyAnnotationDelta(dx, dy) {
        if (!this.groupDrag) return;
        // The delta is whole grid steps, so each item keeps its offset from the grid
        for (const [textId, start] of this.groupDrag.textPositions) {
            const text = this.textManager.getText(textId);
            if (!text) continue;
            text.x = start.x + dx;
            text.y = start.y + dy;
        }
        for (const [probeId, start] of this.groupDrag.probePositions) {
            const probe = this.probeManager.probes.find(p => p.id === probeId);
            if (!probe) continue;
            probe.x = start.x + dx;
            probe.y = start.y + dy;
        }
    }

    _applyComponentDelta(dx, dy) {
        if (!this.groupDrag) return;
        for (const [componentId, startPos] of this.groupDrag.componentPositions.entries()) {
            const component = this.componentManager.components.find(c => c.id === componentId);
            if (!component) continue;
            const snapped = this.viewport.snapToGrid(startPos.x + dx, startPos.y + dy);
            component.x = snapped.x;
            component.y = snapped.y;
            if (this.groupDrag.rigid) {
                // Move the pin nodes along without rerouting the wires on them
                const pinMap = this.componentManager.pinNodeIdsByComponent.get(component.id);
                for (const pin of component.pins) {
                    const nodeId = pinMap?.get(pin.id);
                    if (!nodeId) continue;
                    const pos = component.getPinWorldPosition(pin);
                    this.wireGraph.updateNode(nodeId, pos.x, pos.y);
                }
            } else {
                this.componentManager.syncComponentPins(component);
            }
        }
    }

    _applyWireDelta(dx, dy) {
        if (!this.groupDrag) return;
        for (const nodeId of this.groupDrag.movedNodeIds) {
            const start = this.groupDrag.nodeStartPositions.get(nodeId);
            const node = this.wireGraph.getNode(nodeId);
            if (!start || !node) continue;
            const snapped = this.viewport.snapToGrid(start.x + dx, start.y + dy);
            this.wireGraph.updateNode(nodeId, snapped.x, snapped.y);
        }
    }

    _fixDiagonalSegments(movedNodeIds) {
        const segments = this.wireGraph.getAllSegments();
        for (const segment of segments) {
            const node1 = this.wireGraph.getNode(segment.nodeId1);
            const node2 = this.wireGraph.getNode(segment.nodeId2);
            if (!node1 || !node2) continue;

            const dx = Math.abs(node1.x - node2.x);
            const dy = Math.abs(node1.y - node2.y);
            if (dx < 0.001 || dy < 0.001) continue;

            this.wireGraph.removeSegment(segment.nodeId1, segment.nodeId2);

            const node1Moved = movedNodeIds.has(node1.id);
            const node2Moved = movedNodeIds.has(node2.id);
            let bendX = node2.x;
            let bendY = node1.y;

            if (node1Moved && !node2Moved) {
                bendX = node1.x;
                bendY = node2.y;
            } else if (node2Moved && !node1Moved) {
                bendX = node2.x;
                bendY = node1.y;
            }

            const bendNodeId = this.wireGraph.addNode(bendX, bendY);
            const bendNode = this.wireGraph.getNode(bendNodeId);
            if (bendNode) {
                bendNode.isBend = true;
            }
            this.wireGraph.addSegment(segment.nodeId1, bendNodeId);
            this.wireGraph.addSegment(bendNodeId, segment.nodeId2);
        }
    }

    _finalizeMarqueeSelection() {
        if (!this.marqueeStart || !this.marqueeEnd) return;
        const minX = Math.min(this.marqueeStart.x, this.marqueeEnd.x);
        const maxX = Math.max(this.marqueeStart.x, this.marqueeEnd.x);
        const minY = Math.min(this.marqueeStart.y, this.marqueeEnd.y);
        const maxY = Math.max(this.marqueeStart.y, this.marqueeEnd.y);

        this.selectedComponentIds = new Set();
        for (const component of this.componentManager.components) {
            const bounds = this.componentManager.getComponentBounds(component);
            const inside =
                bounds.x >= minX &&
                bounds.y >= minY &&
                bounds.x + bounds.width <= maxX &&
                bounds.y + bounds.height <= maxY;
            if (inside) {
                this.selectedComponentIds.add(component.id);
            }
        }

        this.selectedSegmentIds = new Set();
        const segments = this.wireGraph.getAllSegments();
        for (const segment of segments) {
            const node1 = this.wireGraph.getNode(segment.nodeId1);
            const node2 = this.wireGraph.getNode(segment.nodeId2);
            if (!node1 || !node2) continue;
            const inside =
                node1.x >= minX && node1.x <= maxX &&
                node1.y >= minY && node1.y <= maxY &&
                node2.x >= minX && node2.x <= maxX &&
                node2.y >= minY && node2.y <= maxY;
            if (inside) {
                this.selectedSegmentIds.add(segment.id);
            }
        }

        // Text labels count when wholly inside, like components
        if (this.textManager) {
            this.textManager.selectedTextIds = new Set();
            for (const text of this.textManager.texts) {
                const bounds = this.textManager.getTextBounds(text);
                if (!bounds) continue;
                const inside =
                    bounds.x >= minX &&
                    bounds.y >= minY &&
                    bounds.x + bounds.width <= maxX &&
                    bounds.y + bounds.height <= maxY;
                if (inside) {
                    this.textManager.selectedTextIds.add(text.id);
                }
            }
        }

        // Probes count when their tip (the point that touches the circuit) is inside
        if (this.probeManager) {
            this.probeManager.selectedProbeIds = new Set();
            for (const probe of this.probeManager.probes) {
                if (probe.x >= minX && probe.x <= maxX && probe.y >= minY && probe.y <= maxY) {
                    this.probeManager.selectedProbeIds.add(probe.id);
                }
            }
        }

        this._applySelectionToManagers();
    }

    _collectMovableNodes() {
        const movedNodeIds = new Set();
        const nodeStartPositions = new Map();

        for (const segmentId of this.selectedSegmentIds) {
            const segment = this.wireGraph.getSegment(segmentId);
            if (!segment) continue;
            const nodeIds = [segment.nodeId1, segment.nodeId2];
            for (const nodeId of nodeIds) {
                const node = this.wireGraph.getNode(nodeId);
                if (!node) continue;
                if (node.isComponentPin) {
                    if (node.componentId && this.selectedComponentIds.has(node.componentId)) {
                        continue; // Component movement will update this pin.
                    }
                    continue; // Anchor pin when component is not selected.
                }
                movedNodeIds.add(nodeId);
                if (!nodeStartPositions.has(nodeId)) {
                    nodeStartPositions.set(nodeId, { x: node.x, y: node.y });
                }
            }
        }

        return { movedNodeIds, nodeStartPositions };
    }

    _captureWireState() {
        const nodes = new Map();
        for (const [id, node] of this.wireGraph.nodes.entries()) {
            nodes.set(id, { ...node });
        }
        const segments = this.wireGraph.getAllSegments().map(seg => ({ ...seg }));
        return {
            nodes,
            segments,
            nextNodeId: this.wireGraph._nextNodeId
        };
    }

    _restoreWireState(state) {
        if (!state) return;
        for (const id of Array.from(this.wireGraph.nodes.keys())) {
            if (!state.nodes.has(id)) {
                this.wireGraph.removeNode(id);
            }
        }

        for (const [id, data] of state.nodes.entries()) {
            const existing = this.wireGraph.getNode(id);
            if (existing) {
                Object.assign(existing, data);
            } else {
                this.wireGraph.nodes.set(id, { ...data });
            }
        }

        this.wireGraph.segments.clear();
        for (const seg of state.segments) {
            this.wireGraph.addSegment(seg.nodeId1, seg.nodeId2);
        }

        this.wireGraph._nextNodeId = state.nextNodeId;
    }

    _setupRenderHook() {
        const originalOnRender = this.viewport.onRender;
        this.viewport.onRender = (ctx, viewport) => {
            originalOnRender?.(ctx, viewport);
            this._renderMarquee(ctx, viewport);
        };
    }

    _renderMarquee(ctx, viewport) {
        if (!this.isMarqueeActive || !this.marqueeStart || !this.marqueeEnd) return;
        const minX = Math.min(this.marqueeStart.x, this.marqueeEnd.x);
        const maxX = Math.max(this.marqueeStart.x, this.marqueeEnd.x);
        const minY = Math.min(this.marqueeStart.y, this.marqueeEnd.y);
        const maxY = Math.max(this.marqueeStart.y, this.marqueeEnd.y);

        viewport.drawRect(
            minX,
            minY,
            maxX - minX,
            maxY - minY,
            'rgba(59, 130, 246, 0.1)',
            '#2563eb',
            1.5
        );
    }

    _enabled() {
        return this.isSelectionEnabled ? this.isSelectionEnabled() : true;
    }
}
