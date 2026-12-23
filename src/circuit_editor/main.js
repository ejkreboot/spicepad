/**
 * Circuit Editor - Main Entry Point
 * 
 * Thin orchestrator that initializes subsystems and wires them together.
 * Domain logic lives in dedicated modules:
 *   - CanvasViewport: transforms and rendering infrastructure
 *   - WireGraph / WireEditor: wire topology and drawing
 *   - ComponentManager / SelectionManager: component lifecycle and selection
 *   - NetlistGenerator: SPICE netlist generation
 *   - ProbeManager: measurement probes
 *   - TextManager / TextEditor: text annotations
 *   - UndoManager: history tracking
 *   - LibraryManager: component library panel
 *   - SubcircuitManager: subcircuit parsing and modal
 *   - ComponentEditorModal: component/probe editing modals
 *   - SimulationController: simulation directives and runner
 *   - ResultsPlotter: Plotly-based result visualization
 *   - CircuitPersistence: save/load/autosave
 *   - KeyboardHandler: keyboard shortcut routing
 *   - StrayWireChecker: finding unconnected wires and warning before export
 *   - PartsPanel: choosing JLCPCB parts and exporting the bill of materials
 */

import '../style.css';
import { CanvasViewport } from './CanvasViewport.js';
import { WireGraph } from './WireGraph.js';
import { WireEditor } from './WireEditor.js';
import { ComponentManager } from './ComponentManager.js';
import { SelectionManager } from './SelectionManager.js';
import { NetlistGenerator } from './NetlistGenerator.js';
import { ProbeManager } from './ProbeManager.js';
import { UndoManager, UNDO_TYPES } from './UndoManager.js';
import { createComponentFromDefinition, Component } from './Component.js';
import { TextManager } from './TextManager.js';
import { TextEditor } from './TextEditor.js';
import { SimulationRuntimeManager } from './SimulationRuntime.js';

import { ResultsPlotter } from './ResultsPlotter.js';
import { SimulationController } from './SimulationController.js';
import { SubcircuitManager } from './SubcircuitManager.js';
import { CircuitPersistence } from './CircuitPersistence.js';
import { ComponentEditorModal } from './ComponentEditorModal.js';
import { LibraryManager } from './LibraryManager.js';
import { KeyboardHandler } from './KeyboardHandler.js';
import { StrayWireChecker } from './StrayWireChecker.js';
import { ClipboardManager } from './ClipboardManager.js';
import { ResultsPanel } from './ResultsPanel.js';
import { SchematicExporter, saveSchematicAs } from './SchematicExporter.js';
import { PartsPanel } from './parts/PartsPanel.js';
import { installAutomationApi } from './AutomationApi.js';
import { installChatPane } from './chat/ChatPane.js';

class CircuitEditorApp {
    constructor() {
        this.canvas = document.getElementById('circuit-canvas');
        if (!this.canvas) {
            console.error('Canvas element not found');
            return;
        }
        
        // Initialize core components
        this.viewport = new CanvasViewport(this.canvas, {
            gridSize: 10,
            backgroundColor: '#fdfdfd'
        });
        
        this.wireGraph = new WireGraph();
        
        this.wireEditor = new WireEditor(this.viewport, this.wireGraph);
        this.componentManager = new ComponentManager(this.viewport, this.wireGraph, {
            isComponentInteractionEnabled: () => this._currentTool === 'select' && !this.wireEditor.isActive
        });
        this.selectionManager = new SelectionManager({
            viewport: this.viewport,
            wireGraph: this.wireGraph,
            componentManager: this.componentManager,
            wireEditor: this.wireEditor,
            isSelectionEnabled: () => !this.wireEditor.isActive && !this.libraryManager.selectedComponentId && this._currentTool !== 'probe' && this._currentTool !== 'text',
            onGroupDragStart: () => this._beginEdit(),
            onGroupDragComplete: () => this._endEdit('Move selection')
        });
        this.netlistGenerator = new NetlistGenerator(this.componentManager, this.wireGraph);
        this.probeManager = new ProbeManager(this.viewport, this.wireGraph, this.componentManager);
        this.netlistGenerator.setProbeManager(this.probeManager);
        // Wire cleanup spares wire carrying a probe, and says when it drops stray wire
        this.wireGraph.getProbeNodeIds = () => this.probeManager.probes.map(probe => probe.nodeId);
        this.wireGraph.onTinyStrayWiresRemoved = (count) => {
            this._setStatus(`Removed ${count} stray wire${count === 1 ? '' : 's'} too short to see ` +
                `(under 1 px, connected to nothing)`);
        };
        this.textManager = new TextManager(this.viewport, {
            isTextDragEnabled: () => this._currentTool !== 'text',
            isInGroupSelection: (textId) => this.selectionManager.isInGroupSelection('text', textId)
        });
        this.textEditor = new TextEditor(this.viewport, this.textManager);
        // Marquee selection, group moves and deletes include text labels and probes
        this.selectionManager.attachAnnotations(this.textManager, this.probeManager);
        this.strayWireChecker = new StrayWireChecker({
            wireGraph: this.wireGraph,
            probeManager: this.probeManager,
            selectionManager: this.selectionManager,
            viewport: this.viewport,
            onBeforeSelect: () => {
                this.wireEditor.finishDrawing();
                this._setTool('select');
                this._updateToolButtons('select');
            },
            setStatus: (message) => this._setStatus(message)
        });
        this.undoManager = new UndoManager();
        this._pendingEditState = null;
        // A click on a text selects just that text
        this.textManager.onTextSelect = () => this.selectionManager.clearSelection();
        this.textManager.onTextDragStart = () => this._beginEdit();
        this.textManager.onTextDragEnd = () => this._endEdit('Move text');
        this.textEditor.onEditStart = () => this._beginEdit();
        this.textEditor.onEditEnd = () => this._endEdit('Edit text');
        // Each wire stroke or drag is recorded as one undo step from start to finish
        this.wireEditor.onEditStart = () => this._beginEdit();
        this.wireEditor.onEditEnd = () => this._endEdit('Edit wires');
        this.componentManager.onComponentDragStart = () => this._beginEdit();
        this.componentManager.onComponentDragEnd = () => this._endEdit('Move component');
        this._componentCounter = 1;
        this._designatorCounters = new Map();
        this._ghostComponent = null;
        this._ghostDefinitionId = null;
        this._ghostDefinition = null;
        this._currentTool = 'select';

        // Initialize extracted modules
        this.libraryManager = new LibraryManager({
            onSelectionChange: (componentId) => {
                // Placing a component needs the select tool; switching tools clears the
                // library selection, so re-apply it once the tool has changed
                if (componentId && this._currentTool !== 'select') {
                    this._setTool('select');
                    this._updateToolButtons('select');
                    this.libraryManager.setSelectedComponent(componentId);
                    return;
                }
                this.selectionManager?.clearSelection();
                this.probeManager.selectedProbeId = null;
            },
            onToolChange: (tool) => {
                const effectiveTool = this._currentTool === 'delete' ? 'select' : tool;
                this._setTool(effectiveTool);
                this._updateToolButtons(effectiveTool);
            }
        });

        this.subcircuitManager = new SubcircuitManager({
            componentManager: this.componentManager,
            getComponentLibrary: () => this.libraryManager.componentLibrary
        });

        this.componentEditorModal = new ComponentEditorModal({
            canvas: this.canvas,
            componentManager: this.componentManager,
            probeManager: this.probeManager,
            textManager: this.textManager,
            subcircuitManager: this.subcircuitManager,
            onSave: () => this._saveToLocalStorage(),
            onEditStart: () => this._beginEdit(),
            onEditEnd: (description) => this._endEdit(description),
            canEditTextOnDoubleClick: () => this._currentTool !== 'text'
        });

        const plotsContainer = document.getElementById('results-plots');
        this.resultsPlotter = new ResultsPlotter(plotsContainer);

        this.simulationController = new SimulationController({
            netlistGenerator: this.netlistGenerator,
            simulationRuntime: new SimulationRuntimeManager(),
            probeManager: this.probeManager,
            resultsPlotter: this.resultsPlotter,
            onSave: () => this._saveToLocalStorage(),
            onRunStart: () => this.resultsPanel.reveal()
        });

        this.persistence = new CircuitPersistence({
            componentManager: this.componentManager,
            wireGraph: this.wireGraph,
            probeManager: this.probeManager,
            textManager: this.textManager,
            viewport: this.viewport,
            getSimDirectives: () => document.getElementById('simulation-preview')?.value || '',
            setSimDirectives: (text) => {
                const ta = document.getElementById('simulation-preview');
                if (ta) ta.value = text;
            },
            onUpdateSimBadge: () => this.simulationController.updateSimulationBadge(),
            confirmBeforeExport: () => this.strayWireChecker.confirmBefore('Export'),
            lookUpFootprints: () => this.partsPanel.footprints.ensure(),
            setStatus: (message) => this._setStatus(message)
        });

        this.keyboardHandler = new KeyboardHandler(this);
        
        // Wire up UI elements
        this._setupUI();

        // Component placement
        this._setupPlacement();

        // Ghost preview
        this._setupGhostPreview();

        // Copy/paste; its mouse handlers wrap all the others, so it comes after them
        this.clipboard = new ClipboardManager(this);

        // Component editor modal
        this.componentEditorModal.setupComponentEditor();

        // Subcircuit entry modal
        this.subcircuitManager.setupSubcircuitModal();
        
        // Netlist modal
        this._setupNetlistModal();
        
        // Simulation modal
        this.simulationController.setupSimulationModal();

        // Compare analyses modal
        this.simulationController.setupCompareModal();

        // Ngspice runner
        this.simulationController.setupSimulationRunner();
        
        // Save/Load functionality
        // Adopt the loaded file's counters, or new parts reuse numbers from the previous circuit
        this.persistence.setupSaveLoad(() => ({
            componentCounter: this._componentCounter,
            designatorCounters: this._designatorCounters
        }), (counters) => {
            this._componentCounter = counters.componentCounter;
            this._designatorCounters = counters.designatorCounters;
            // Undo history belongs to the previous circuit; undoing into it would swap circuits
            this.undoManager.clear();
        });

        // Library import/export
        this.libraryManager.setupLibraryImport();

        // Load component library
        this._loadComponentLibrary();
        
        // Keyboard handling
        this.keyboardHandler.setupKeyboard();
        
        // Load saved circuit from localStorage
        this.persistence.loadFromLocalStorage((counters) => {
            this._componentCounter = counters.componentCounter;
            this._designatorCounters = counters.designatorCounters;
        });
        
        // Setup auto-save
        this.persistence.setupAutoSave(() => ({
            componentCounter: this._componentCounter,
            designatorCounters: this._designatorCounters
        }), () => this.clipboard.isPlacing);
        
        // Results panel: docked, closed or in its own window
        this.resultsPanel = new ResultsPanel({
            setStatus: (message) => this._setStatus(message),
            onBeforeMove: () => this.simulationController.closeCompareModal(),
            onWindowKeyDown: (event) => {
                if (event.key === 'Escape') {
                    this.simulationController.closeCompareModal();
                } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !this.assistantBusy) {
                    event.preventDefault();
                    this.simulationController.runSimulation();
                }
            }
        });
        document.getElementById('toolbar-run-btn')?.addEventListener('click', () => {
            this.simulationController.runSimulation();
        });

        // JLCPCB parts and bill of materials
        this.partsPanel = new PartsPanel({
            getComponents: () => this.componentManager.components,
            getWires: () => this.wireGraph.toJSON(),
            beginEdit: () => this._beginEdit(),
            endEdit: (description) => this._endEdit(description),
            setStatus: (message) => this._setStatus(message),
            isLocked: () => Boolean(this.assistantBusy)
        });
        this.partsPanel.setup();

        // Schematic as image / PDF
        this.schematicExporter = new SchematicExporter(this);
        this._setupExportMenu();
        
        // Initial render
        this.viewport.render();
    }

    // ==================== Modal State ====================

    _isModalOpen() {
        return this.componentEditorModal.isModalOpen
            || this.subcircuitManager.isModalOpen
            || this.simulationController.isModalOpen
            || this._netlistModalOpen
            || this.strayWireChecker.isModalOpen
            || Boolean(this.partsPanel?.isModalOpen);
    }

    _setStatus(message) {
        const statusMessage = document.getElementById('status-message');
        if (statusMessage) statusMessage.textContent = message;
    }

    // ==================== View ====================

    /**
     * World-space box around every part, wire, probe and text, or null if empty
     */
    _getContentBounds() {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        const add = (x, y, w = 0, h = 0) => {
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x + w);
            maxY = Math.max(maxY, y + h);
        };
        // Labels sit outside a part's box, so allow some room around it
        const labelRoom = 20;
        for (const component of this.componentManager.components) {
            const b = this.componentManager.getComponentBounds(component);
            add(b.x - labelRoom, b.y - labelRoom, b.width + labelRoom * 2, b.height + labelRoom * 2);
        }
        for (const node of this.wireGraph.getAllNodes()) add(node.x, node.y);
        for (const probe of this.probeManager.probes) add(probe.x - 30, probe.y - 50, 60, 60);
        for (const text of this.textManager.texts) {
            const b = this.textManager._getTextBounds(text);
            if (b) add(b.x, b.y, b.width, b.height);
            else add(text.x, text.y);
        }
        return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
    }

    _zoomToFit() {
        const bounds = this._getContentBounds();
        if (!bounds) {
            this.viewport.resetView();
            return;
        }
        this.viewport.fitToBounds(bounds, { padding: 40, maxZoom: 2 });
    }

    // ==================== UI Setup ====================
    
    _setupUI() {
        this._netlistModalOpen = false;

        // Zoom indicator
        const zoomIndicator = document.getElementById('zoom-indicator');
        if (zoomIndicator) {
            this.viewport.onZoomChange = (zoom) => {
                zoomIndicator.textContent = `${Math.round(zoom * 100)}%`;
            };
        }
        
        // Coordinate display
        const coordDisplay = document.getElementById('coord-display');
        if (coordDisplay) {
            const originalOnMouseMove = this.viewport.onMouseMove;
            this.viewport.onMouseMove = (worldX, worldY, event) => {
                const snapped = this.viewport.snapToGrid(worldX, worldY);
                coordDisplay.textContent = `X: ${snapped.x} Y: ${snapped.y}`;
                originalOnMouseMove?.(worldX, worldY, event);
            };
        }
        
        // Status message
        const statusMessage = document.getElementById('status-message');
        if (statusMessage) {
            this.wireEditor.onStatusChange = (message) => {
                statusMessage.textContent = message;
            };
            this.textEditor.onStatusChange = (message) => {
                statusMessage.textContent = message;
            };
        }
        
        document.getElementById('zoom-fit-btn')?.addEventListener('click', () => this._zoomToFit());
        document.getElementById('find-stray-wires-btn')?.addEventListener('click', () => {
            this.strayWireChecker.showStrayWires();
        });

        // New (clear) button
        const clearBtn = document.getElementById('clear-btn');
        if (clearBtn) {
            clearBtn.addEventListener('click', async () => {
                const answer = confirm('Save the current circuit before creating a new one?');
                if (answer) {
                    await this.persistence.saveToFile(this._componentCounter, this._designatorCounters);
                }
                this.wireEditor.clear();
                this.componentManager.components = [];
                this.componentManager.pinNodeIdsByComponent.clear();
                this.probeManager.clear();
                this.textManager.clear();
                this._componentCounter = 1;
                this._designatorCounters.clear();
                // Clear simulation directives
                const simTA = document.getElementById('simulation-preview');
                if (simTA) simTA.value = '';
                this.simulationController.updateSimulationBadge();
                // Clear simulation results
                this.resultsPlotter.clearPlot();
                this._saveToLocalStorage();
                this.viewport.render();
            });
        }
        
        // Tool buttons
        const toolButtons = document.querySelectorAll('.tool-btn');
        toolButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                const tool = btn.dataset.tool;
                this._setTool(tool);
                
                toolButtons.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                
                this._updateProbeTypeSelector(tool);
            });
        });
        
        // Probe type selector buttons
        const probeTypeButtons = document.querySelectorAll('.probe-type-btn');
        probeTypeButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                const probeType = btn.dataset.probeType;
                this.probeManager.setProbeType(probeType);
                
                probeTypeButtons.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                
                this.viewport.render();
            });
        });

        // Font size for new text
        const textSizeInput = document.getElementById('text-size-tool-input');
        if (textSizeInput) {
            textSizeInput.value = String(this.textManager.fontSize);
            textSizeInput.addEventListener('change', () => {
                const min = Number(textSizeInput.min) || 1;
                const max = Number(textSizeInput.max) || 200;
                const size = Math.round(Number(textSizeInput.value));
                if (Number.isFinite(size) && size > 0) {
                    this.textManager.fontSize = Math.min(Math.max(size, min), max);
                }
                textSizeInput.value = String(this.textManager.fontSize);
                this.viewport.render();
            });
            // Enter applies the size and hands the keyboard back to the canvas
            textSizeInput.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') textSizeInput.blur();
            });
        }
    }
    
    _updateProbeTypeSelector(tool) {
        const probeTypeSelector = document.getElementById('probe-type-selector');
        if (probeTypeSelector) {
            probeTypeSelector.style.display = tool === 'probe' ? 'inline-flex' : 'none';
        }
        const textSizeSelector = document.getElementById('text-size-selector');
        if (textSizeSelector) {
            textSizeSelector.style.display = tool === 'text' ? 'inline-flex' : 'none';
        }
    }

    async _loadComponentLibrary() {
        await this.libraryManager.loadComponentLibrary();
        // Start with select tool active
        this.wireEditor.setActive(false);
        this.probeManager.setGhostPosition(null);
        this.canvas.style.cursor = 'default';
        this._updateToolButtons('select');
    }
    
    // ==================== Tool State ====================

    _setTool(toolName) {
        // Switching tools drops pasted items still following the mouse
        this.clipboard?.commitPlacement();
        this._currentTool = toolName;
        switch (toolName) {
            case 'wire':
                this._clearSelection();
                this.wireEditor.setActive(true);
                this.textEditor.setActive(false);
                this.probeManager.setGhostPosition(null);
                this.canvas.style.cursor = 'crosshair';
                break;
            case 'probe':
                this._clearSelection();
                this.wireEditor.setActive(false);
                this.textEditor.setActive(false);
                this.canvas.style.cursor = 'crosshair';
                break;
            case 'text':
                this._clearSelection();
                this.wireEditor.setActive(false);
                this.textEditor.setActive(true);
                this.probeManager.setGhostPosition(null);
                this.canvas.style.cursor = 'text';
                break;
            case 'delete':
                this._clearSelection();
                this.wireEditor.setActive(false);
                this.textEditor.setActive(false);
                this.probeManager.setGhostPosition(null);
                this.canvas.style.cursor = 'not-allowed';
                break;
            case 'select':
                this._clearSelection();
                this.wireEditor.setActive(false);
                this.textEditor.setActive(false);
                this.probeManager.setGhostPosition(null);
                this.canvas.style.cursor = 'default';
                break;
        }
        
        this._updateProbeTypeSelector(toolName);
    }

    _clearSelection() {
        this.clipboard?.commitPlacement();
        this.selectionManager?.clearSelection();
        this.libraryManager.selectedComponentId = null;
        this.libraryManager.clearSelection();
        this.probeManager.selectedProbeId = null;
        this._ghostComponent = null;
        this._ghostDefinitionId = null;
        this._ghostDefinition = null;
    }
    
    _updateToolButtons(activeTool) {
        const toolButtons = document.querySelectorAll('.tool-btn');
        toolButtons.forEach(btn => {
            btn.classList.toggle('active', btn.dataset.tool === activeTool);
        });
    }

    // ==================== Deletion ====================

    _deleteSelected() {
        // Components, wires, text labels and probes go in one undo step
        if (!this.selectionManager.hasSelection()) return;
        this._beginEdit();
        this.selectionManager.deleteSelected();
        this._endEdit('Delete selection');
        this._setStatus('Ready'); // Drop any message about what was selected
        this.viewport.render();
    }
    
    _deleteItemAt(worldX, worldY) {
        let deleted = false;
        
        const probe = this.probeManager.getProbeAt(worldX, worldY);
        if (probe) {
            this.undoManager.recordAction(UNDO_TYPES.DELETE_PROBE, {
                probe: { ...probe }
            });
            this.probeManager.removeProbe(probe.id);
            deleted = true;
        }
        
        if (!deleted) {
            const text = this.textManager.getTextAt(worldX, worldY);
            if (text) {
                this.undoManager.recordAction(UNDO_TYPES.FULL_STATE, {
                    stateBefore: this._serialize(),
                    description: 'Delete text'
                });
                this.textManager.removeText(text.id);
                const lastAction = this.undoManager.undoStack[this.undoManager.undoStack.length - 1];
                if (lastAction) {
                    lastAction.data.stateAfter = this._serialize();
                }
                deleted = true;
            }
        }
        
        if (!deleted) {
            const component = this.componentManager.getComponentAt(worldX, worldY);
            if (component) {
                this.undoManager.recordAction(UNDO_TYPES.FULL_STATE, {
                    stateBefore: this._serialize(),
                    description: 'Delete component'
                });
                this.componentManager.removeComponent(component.id);
                const lastAction = this.undoManager.undoStack[this.undoManager.undoStack.length - 1];
                if (lastAction) {
                    lastAction.data.stateAfter = this._serialize();
                }
                deleted = true;
            }
        }
        
        if (!deleted) {
            const segmentHit = this.wireGraph.getSegmentAt(worldX, worldY, this.wireEditor.segmentHitTolerance ?? 5);
            if (segmentHit) {
                const segment = segmentHit.segment;
                const node1 = this.wireGraph.getNode(segment.nodeId1);
                const node2 = this.wireGraph.getNode(segment.nodeId2);
                this.undoManager.recordAction(UNDO_TYPES.DELETE_WIRE_SEGMENT, {
                    segment: {
                        nodeId1: segment.nodeId1,
                        nodeId2: segment.nodeId2,
                        node1: { x: node1?.x, y: node1?.y },
                        node2: { x: node2?.x, y: node2?.y }
                    }
                });
                this.wireGraph.removeSegment(segmentHit.segment.nodeId1, segmentHit.segment.nodeId2);
                this.wireGraph.cleanup();
                deleted = true;
            }
        }
        
        if (deleted) {
            this._saveToLocalStorage();
            this.viewport.render();
        }
    }

    // ==================== Component Placement & Ghost Preview ====================

    _setupPlacement() {
        const originalOnClick = this.viewport.onClick;
        this.viewport.onClick = (worldX, worldY, event) => {
            if (this.wireEditor.isActive) {
                originalOnClick?.(worldX, worldY, event);
                return;
            }

            if (this._isModalOpen()) {
                originalOnClick?.(worldX, worldY, event);
                return;
            }

            const snapped = this.viewport.snapToGrid(worldX, worldY);

            if (this._currentTool === 'delete') {
                this._deleteItemAt(snapped.x, snapped.y);
                originalOnClick?.(worldX, worldY, event);
                return;
            }

            if (this._currentTool === 'probe') {
                const existingProbe = this.probeManager.getProbeAt(snapped.x, snapped.y);
                if (existingProbe) {
                    this.probeManager.selectedProbeId = existingProbe.id;
                    this.viewport.render();
                } else {
                    this.probeManager.addProbe(snapped.x, snapped.y, null, this.probeManager.getGhostRotation());
                }
                originalOnClick?.(worldX, worldY, event);
                return;
            }

            if (this._currentTool === 'text') {
                originalOnClick?.(worldX, worldY, event);
                return;
            }

            if (!this.libraryManager.selectedComponentId) {
                originalOnClick?.(worldX, worldY, event);
                return;
            }

            const hit = this.componentManager.getComponentAt(snapped.x, snapped.y);
            if (!hit) {
                void this._placeSelectedComponent(snapped);
            }

            originalOnClick?.(worldX, worldY, event);
        };

        const originalOnMouseMove = this.viewport.onMouseMove;
        this.viewport.onMouseMove = (worldX, worldY, event) => {
            originalOnMouseMove?.(worldX, worldY, event);
            
            if (this._currentTool === 'probe') {
                const snapped = this.viewport.snapToGrid(worldX, worldY);
                this.probeManager.setGhostPosition(snapped);
            }
        };

        const originalOnMouseDown = this.viewport.onMouseDown;
        this.viewport.onMouseDown = (worldX, worldY, event) => {
            if (this._currentTool !== 'probe' && !this.wireEditor.isActive && event.button === 0) {
                const snapped = this.viewport.snapToGrid(worldX, worldY);
                const hit = this.probeManager.getProbeAt(snapped.x, snapped.y);
                // A probe in a multi-item selection moves with the rest (SelectionManager)
                if (hit && !this.selectionManager.isInGroupSelection('probe', hit.id)) {
                    this.selectionManager.clearSelection();
                    this._beginEdit();
                    this.probeManager.onMouseDown(worldX, worldY, event);
                    event.__probeHandled = true;
                    return;
                }
            }
            originalOnMouseDown?.(worldX, worldY, event);
        };

        const originalOnMouseUp = this.viewport.onMouseUp;
        this.viewport.onMouseUp = (worldX, worldY, event) => {
            if (this.probeManager.onMouseUp(worldX, worldY, event)) {
                event.__probeHandled = true;
                this._endEdit('Move probe');
            }
            originalOnMouseUp?.(worldX, worldY, event);
        };

        const existingOnMouseMove = this.viewport.onMouseMove;
        this.viewport.onMouseMove = (worldX, worldY, event) => {
            if (this.probeManager.onMouseMove(worldX, worldY, event)) {
                event.__probeHandled = true;
            }
            existingOnMouseMove?.(worldX, worldY, event);
        };
    }

    _setupGhostPreview() {
        const originalOnRender = this.viewport.onRender;
        this.viewport.onRender = (ctx, viewport) => {
            originalOnRender?.(ctx, viewport);
            this._renderGhostPreview(ctx, viewport);
        };
    }

    _renderGhostPreview(ctx, viewport) {
        if (this.wireEditor.isActive) return;
        if (!this.libraryManager.selectedComponentId) return;
        if (!viewport.showCrosshair) return;
        if (this.componentManager.isDragging) return;

        const definition = this.libraryManager.componentLibrary[this.libraryManager.selectedComponentId];
        if (!definition) return;

        const mouse = viewport.getMouseWorld();
        const snapped = viewport.snapToGrid(mouse.x, mouse.y);
        const ghost = this._getGhostComponent(definition, snapped);
        if (!ghost) return;

        this.componentManager.renderGhostComponent(ctx, viewport, ghost);
    }

    _getGhostComponent(definition, position) {
        const definitionId = this.libraryManager.selectedComponentId;
        const shouldRebuild =
            !this._ghostComponent ||
            this._ghostDefinitionId !== definitionId ||
            this._ghostDefinition !== definition;

        if (shouldRebuild) {
            this._ghostComponent = createComponentFromDefinition({
                instanceId: `ghost-${definitionId}`,
                definitionId,
                definition,
                position,
                designatorText: '',
                valueText: null
            });
            this._ghostDefinitionId = definitionId;
            this._ghostDefinition = definition;
        } else {
            this._ghostComponent.x = position.x;
            this._ghostComponent.y = position.y;
        }

        // Preview the name a placed flag will get, since the tag is sized to it
        if (definition.isNetFlag) {
            this._ghostComponent.meta.designatorText = this._lastNetFlagName() ?? definition.designator?.prefix ?? '';
        }

        return this._ghostComponent;
    }

    async _placeSelectedComponent(position) {
        const definitionId = this.libraryManager.selectedComponentId;
        const baseDefinition = this.libraryManager.componentLibrary[definitionId];
        if (!baseDefinition) return;

        let resolvedDefinition = baseDefinition;
        let resolvedDefinitionId = definitionId;

        if (baseDefinition.dynamicSubcircuit) {
            const userInput = await this.subcircuitManager.promptSubcircuitDefinition();
            if (!userInput) return;
            const { name, pins, definitionText } = userInput;
            const uniqueness = this.subcircuitManager.ensureUniqueSubcircuitName(name, definitionText);
            const built = this.subcircuitManager.buildDynamicSubcircuitDefinition(
                { name: uniqueness.name, pins, definitionText: uniqueness.definitionText },
                this.viewport?.gridSize ?? 10
            );
            resolvedDefinition = built.definition;
            resolvedDefinitionId = built.definitionId;
        }

        // Pin nets are keyed by component id, so a reused id would merge two parts' nets
        let instanceId = `${resolvedDefinitionId}-${this._componentCounter++}`;
        while (this.componentManager.components.some(c => c.id === instanceId)) {
            instanceId = `${resolvedDefinitionId}-${this._componentCounter++}`;
        }
        const designatorTemplate = resolvedDefinition.designator
            || baseDefinition.designator
            || (resolvedDefinition.componentType === 'subcircuit' ? { prefix: 'X', autoIncrement: true } : null);
        const designatorText = resolvedDefinition.isNetFlag
            ? this._lastNetFlagName() ?? this._nextDesignator(designatorTemplate)
            : this._nextDesignator(designatorTemplate);
        const valueText = resolvedDefinition.componentType === 'subcircuit' ? null : resolvedDefinition.defaultValue ?? null;

        const component = createComponentFromDefinition({
            instanceId,
            definitionId: resolvedDefinitionId,
            definition: resolvedDefinition,
            position,
            designatorText,
            valueText
        });
		
        if (this._ghostComponent) {
            component.rotation = this._ghostComponent.rotation || 0;
        }

        if (resolvedDefinition.dynamicSubcircuit) {
            component.meta.dynamicSubcircuit = true;
            component.meta.allowRotation = resolvedDefinition.allowRotation ?? false;
            component.rotation = 0;
        }
		
        this.undoManager.recordAction(UNDO_TYPES.FULL_STATE, {
            stateBefore: this._serialize(),
            description: 'Add component'
        });
		
        this.componentManager.addComponent(component);
		
        const lastAction = this.undoManager.undoStack[this.undoManager.undoStack.length - 1];
        if (lastAction) {
            lastAction.data.stateAfter = this._serialize();
        }

        // A flag is only useful once named, so ask right away (Enter keeps the suggested name)
        if (resolvedDefinition.isNetFlag) {
            this.componentEditorModal.openComponentModal(component, {
                onSaved: () => {
                    if (lastAction) {
                        lastAction.data.stateAfter = this._serialize();
                    }
                    this._saveToLocalStorage();
                }
            });
        }
    }

    _lastNetFlagName() {
        const components = this.componentManager.components;
        for (let i = components.length - 1; i >= 0; i--) {
            const name = components[i].meta?.isNetFlag ? components[i].meta.designatorText : '';
            if (name) return name;
        }
        return null;
    }

    _nextDesignator(designator) {
        if (!designator) return '';
        const prefix = designator.prefix ?? '';
        if (!designator.autoIncrement) return prefix;
        // SPICE names are case-insensitive; skip any taken by a hand-edited or stale-counter part
        const inUse = new Set(
            this.componentManager.components
                .map(c => (c.meta?.designatorText || '').toUpperCase())
                .filter(Boolean)
        );
        let next = this._designatorCounters.get(prefix) ?? 0;
        do {
            next++;
        } while (inUse.has(`${prefix}${next}`.toUpperCase()));
        this._designatorCounters.set(prefix, next);
        return `${prefix}${next}`;
    }

    // ==================== Netlist Modal ====================
    
    _setupNetlistModal() {
        const netlistBtn = document.getElementById('netlist-btn');
        const netlistModal = document.getElementById('netlist-modal');
        const closeBtn = netlistModal?.querySelector('.modal-close');
        const copyBtn = document.getElementById('copy-netlist-btn');
        const downloadBtn = document.getElementById('download-netlist-btn');
        
        netlistBtn?.addEventListener('click', () => this._showNetlistModal());
        closeBtn?.addEventListener('click', () => this._closeNetlistModal());
        copyBtn?.addEventListener('click', () => this._copyNetlistToClipboard());
        downloadBtn?.addEventListener('click', () => this._downloadNetlist());
    }
    
    _showNetlistModal() {
        const modal = document.getElementById('netlist-modal');
        const content = document.getElementById('netlist-output');
        if (!modal || !content) return;
        
        try {
            const rawText = (document.getElementById('simulation-preview')?.value || '').trim() || 'op';
            const netlist = this.netlistGenerator.generate([{ type: 'custom', text: rawText }]);
            content.textContent = netlist;
            modal.classList.add('is-open');
            modal.setAttribute('aria-hidden', 'false');
            this._netlistModalOpen = true;
        } catch (error) {
            console.error('Failed to generate netlist:', error);
            content.textContent = `Error generating netlist:\n${error.message}`;
            modal.classList.add('is-open');
            modal.setAttribute('aria-hidden', 'false');
            this._netlistModalOpen = true;
        }
    }
    
    _closeNetlistModal() {
        const modal = document.getElementById('netlist-modal');
        if (modal) {
            modal.classList.remove('is-open');
            modal.setAttribute('aria-hidden', 'true');
        }
        this._netlistModalOpen = false;
    }
    
    async _copyNetlistToClipboard() {
        const content = document.getElementById('netlist-output');
        const btn = document.getElementById('copy-netlist-btn');
        if (!content || !btn) return;

        const netlistText = content.textContent || '';
        const originalText = btn.textContent;

        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(netlistText);
            } else {
                this._copyTextFallback(netlistText);
            }

            btn.textContent = 'Copied';
            setTimeout(() => {
                btn.textContent = originalText;
            }, 2000);
        } catch (error) {
            console.error('Failed to copy netlist:', error);
            btn.textContent = 'Copy Failed';
            setTimeout(() => {
                btn.textContent = originalText;
            }, 2000);
        }
    }

    _copyTextFallback(text) {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
    }
    
    _downloadNetlist() {
        const content = document.getElementById('netlist-output');
        if (!content) return;
        
        const blob = new Blob([content.textContent], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'circuit.cir';
        a.click();
        URL.revokeObjectURL(url);
    }

    // ==================== Persistence Helpers ====================

    _serialize() {
        // Deep copy so later edits to live components can't alter saved undo states
        return JSON.parse(JSON.stringify(
            this.persistence.serialize(this._componentCounter, this._designatorCounters)
        ));
    }

    _saveToLocalStorage() {
        this.persistence.saveToLocalStorage(this._componentCounter, this._designatorCounters);
    }

    // ==================== Schematic Export ====================

    _setupExportMenu() {
        const button = document.getElementById('export-btn');
        const menu = document.getElementById('export-menu');
        if (!button || !menu) return;

        const setOpen = (open) => {
            menu.hidden = !open;
            button.setAttribute('aria-expanded', String(open));
        };
        button.addEventListener('click', () => setOpen(menu.hidden));
        // Choosing an item closes the menu too
        document.addEventListener('click', (event) => {
            if (!button.contains(event.target)) setOpen(false);
        });
        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape' || menu.hidden) return;
            event.stopPropagation();
            setOpen(false);
            button.focus();
        }, true);

        menu.querySelectorAll('[data-schematic-format]').forEach((item) => {
            item.addEventListener('click', () => void this._exportSchematic(item.dataset.schematicFormat));
        });
    }

    async _exportSchematic(format) {
        this.textEditor.finishEditing();
        if (!this._getContentBounds()) {
            this._setStatus('Nothing to export: the schematic is empty');
            return;
        }
        if (!(await this.strayWireChecker.confirmBefore('Export'))) return;
        try {
            const name = await saveSchematicAs(this.schematicExporter, format);
            if (name) this._setStatus(`Exported ${name}`);
        } catch (error) {
            console.error('Schematic export failed:', error);
            this._setStatus(`Export failed: ${error.message}`);
        }
    }

    // ==================== Undo/Redo ====================
    
    _beginEdit() {
        this._pendingEditState = this._serialize();
    }

    _endEdit(description) {
        const stateBefore = this._pendingEditState;
        this._pendingEditState = null;
        if (!stateBefore) return;

        const stateAfter = this._serialize();
        if (JSON.stringify(stateBefore) === JSON.stringify(stateAfter)) return;

        this.undoManager.recordAction(UNDO_TYPES.FULL_STATE, { stateBefore, stateAfter, description });
        this._saveToLocalStorage();
    }

    _undo() {
        // Commit a wire or text still being edited so undo removes it rather than an older step
        this.wireEditor.finishDrawing();
        this.textEditor.finishEditing();
        const success = this.undoManager.undo((action) => {
            try {
                switch (action.type) {
                    case UNDO_TYPES.ADD_COMPONENT:
                        this.componentManager.removeComponent(action.data.component.id);
                        break;
                        
                    case UNDO_TYPES.DELETE_COMPONENT: {
                        const comp = action.data.component;
                        const component = new Component({
                            id: comp.id,
                            name: comp.name,
                            x: comp.x,
                            y: comp.y,
                            width: comp.width,
                            height: comp.height,
                            rotation: comp.rotation,
                            pins: comp.pins,
                            meta: comp.meta
                        });
                        this.componentManager.addComponent(component);
                        break;
                    }
                    
                    case UNDO_TYPES.DELETE_WIRE_SEGMENT: {
                        const { segment } = action.data;
                        const nodeId1 = this.wireGraph.addNode(segment.node1.x, segment.node1.y);
                        const nodeId2 = this.wireGraph.addNode(segment.node2.x, segment.node2.y);
                        this.wireGraph.addSegment(nodeId1, nodeId2);
                        break;
                    }
                    
                    case UNDO_TYPES.DELETE_PROBE: {
                        const { probe } = action.data;
                        this.probeManager.restoreProbe(probe, { render: false });
                        break;
                    }
                    
                    case UNDO_TYPES.FULL_STATE: {
                        const counters = this.persistence.deserialize(action.data.stateBefore);
                        this._componentCounter = counters.componentCounter;
                        this._designatorCounters = counters.designatorCounters;
                        break;
                    }
                    
                    default:
                        console.warn('Unknown undo action type:', action.type);
                        return false;
                }
                
                this._saveToLocalStorage();
                this.viewport.render();
                return true;
            } catch (error) {
                console.error('Undo failed:', error);
                return false;
            }
        });
        
        if (!success && this.undoManager.canUndo()) {
            console.log('Nothing to undo');
        }
    }
    
    _redo() {
        this.wireEditor.finishDrawing();
        this.textEditor.finishEditing();
        const success = this.undoManager.redo((action) => {
            try {
                switch (action.type) {
                    case UNDO_TYPES.ADD_COMPONENT: {
                        const comp = action.data.component;
                        const component = new Component({
                            id: comp.id,
                            name: comp.name,
                            x: comp.x,
                            y: comp.y,
                            width: comp.width,
                            height: comp.height,
                            rotation: comp.rotation,
                            pins: comp.pins,
                            meta: comp.meta
                        });
                        this.componentManager.addComponent(component);
                        break;
                    }
                    
                    case UNDO_TYPES.DELETE_COMPONENT:
                        this.componentManager.removeComponent(action.data.component.id);
                        break;
                        
                    case UNDO_TYPES.DELETE_WIRE_SEGMENT: {
                        const { segment } = action.data;
                        this.wireGraph.removeSegment(segment.nodeId1, segment.nodeId2);
                        this.wireGraph.cleanup();
                        break;
                    }
                    
                    case UNDO_TYPES.DELETE_PROBE: {
                        this.probeManager.removeProbe(action.data.probe.id);
                        break;
                    }
                    
                    case UNDO_TYPES.FULL_STATE: {
                        const counters = this.persistence.deserialize(action.data.stateAfter);
                        this._componentCounter = counters.componentCounter;
                        this._designatorCounters = counters.designatorCounters;
                        break;
                    }
                    
                    default:
                        console.warn('Unknown redo action type:', action.type);
                        return false;
                }
                
                this._saveToLocalStorage();
                this.viewport.render();
                return true;
            } catch (error) {
                console.error('Redo failed:', error);
                return false;
            }
        });
        
        if (!success && this.undoManager.canRedo()) {
            console.log('Nothing to redo');
        }
    }
}

// Initialize when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
    window.circuitEditor = new CircuitEditorApp();
    const api = installAutomationApi(window.circuitEditor);
    installChatPane(window.circuitEditor, api);
});
