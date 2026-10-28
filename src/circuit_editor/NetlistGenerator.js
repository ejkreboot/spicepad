/**
 * NetlistGenerator - Generates ngspice netlist from circuit components and wires
 */

import { resolveSubcircuitOverride } from './SubcircuitManager.js';

const DEFAULT_SIMULATION_OPTIONS = [
];

// Net flag names that join the flagged net to SPICE ground (node 0)
const GROUND_NET_ALIASES = new Set(['0', 'gnd']);

// ngspice picks the element kind from the instance name's first letter
const ELEMENT_LETTERS = {
    resistor: 'R',
    capacitor: 'C',
    inductor: 'L',
    voltage: 'V',
    current: 'I',
    diode: 'D',
    bjt: 'Q',
    mosfet: 'M',
    jfet: 'J',
    subcircuit: 'X'
};

export class NetlistGenerator {
    /**
     * @param {import('./ComponentManager.js').ComponentManager} componentManager
     * @param {import('./WireGraph.js').WireGraph} wireGraph
     * @param {import('./ProbeManager.js').ProbeManager} [probeManager]
     */
    constructor(componentManager, wireGraph, probeManager = null) {
        this.componentManager = componentManager;
        this.wireGraph = wireGraph;
        this.probeManager = probeManager;
        this.simulationDirectives = []; // Will be set by the app
        this._netFlagLinks = new Map(); // Rebuilt on each generate; see _buildNetFlagLinks
    }

    /**
     * Set the probe manager reference
     * @param {import('./ProbeManager.js').ProbeManager} probeManager
     */
    setProbeManager(probeManager) {
        this.probeManager = probeManager;
    }

    /**
     * Generate a complete ngspice netlist
     * @param {Array} [customDirectives] - Optional simulation directives to use
     * @returns {string} The netlist text
     */
    generate(customDirectives = null) {
        return this.generateWithMetadata(customDirectives).netlist;
    }

    /**
     * Generate netlist and return accompanying metadata
     * @param {Array} [customDirectives]
    * @returns {{ netlist: string, netMap: Map<number, string>, netNames: string[], probeInfo: Array<{label: string, node?: string, sourceName?: string, type: string}>, analysisType: string, runtimeSignals: string[] }}
     */
    generateWithMetadata(customDirectives = null) {

        const lines = [];
        
        // Title line
        lines.push('* SpicePad Circuit');
        lines.push('* Generated: ' + new Date().toISOString());
        lines.push('');

        // Refresh probe connections before using their node assignments
        if (this.probeManager) {
            this.probeManager.refreshConnections();
        }

        // Same-named net flags behave as invisible wires during connectivity walks
        this._netFlagLinks = this._buildNetFlagLinks();

        // Build net assignments (map node IDs to net names)
        const netMap = this._buildNetMap();

        // Insert virtual elements for current probes and split nets accordingly
        const { currentProbeLines, currentProbeMeta } = this._processCurrentProbes(netMap);

        // Recompute net names after any probe-induced splits
        const netNames = Array.from(new Set(netMap.values())).filter(name => name !== '0');

        // Inline subcircuit definitions so instances resolve
        const subcircuitBlocks = this._collectSubcircuits();
        if (subcircuitBlocks.length > 0) {
            lines.push('* Subcircuits');
            subcircuitBlocks.forEach((block, index) => {
                block.forEach(line => lines.push(line));
                if (index < subcircuitBlocks.length - 1) {
                    lines.push('');
                }
            });
            lines.push('');
        }

        // Generate component lines
        const componentLines = this._generateComponentLines(netMap);
        if (componentLines.length > 0 || currentProbeLines.length > 0) {
            lines.push('* Components');
            if (componentLines.length > 0) {
                lines.push(...componentLines);
            }
            if (currentProbeLines.length > 0) {
                if (componentLines.length > 0) lines.push('');
                lines.push('* Current probes (virtual 0V sources for measurement)');
                lines.push(...currentProbeLines);
            }
            lines.push('');
        }

        // Add any custom models
        const models = this._collectModels();
        if (models.length > 0) {
            lines.push('* Models');
            lines.push(...models);
            lines.push('');
        }

        // Build probe info and signals for filtering results
        const probeInfo = this._buildProbeInfo(netMap, currentProbeMeta);
        const runtimeSignals = this._resolveControlSignals(null, netNames, probeInfo);

        // Add simulation commands and detect analysis type
        const directives = customDirectives || this.simulationDirectives;
        let analysisType = 'op'; // default

        // Expand all directive texts into individual lines, split by ownership:
        //   - Lines starting with '.' are standard SPICE directives (netlist body)
        //   - All other non-empty lines are ngspice control commands (.control block)
        const bodyLines = [];    // outside .control
        const controlLines = []; // inside .control

        if (directives && directives.length > 0) {
            directives.forEach(dir => {
                const raw = dir.text || dir;
                const split = raw.split('\n').map(l => l.trim()).filter(l => {
                    if (!l.length || l.startsWith('*')) return false;
                    const ll = l.toLowerCase();
                    // Strip any .control/.endc the user typed — the generator adds its own
                    if (ll === '.control' || ll === '.endc') return false;
                    return true;
                });
                for (const line of split) {
                    const lower = line.toLowerCase();
                    // Detect analysis type from both dotted and bare forms
                    if (lower.startsWith('.ac') || lower.startsWith('ac ')) analysisType = 'ac';
                    else if (lower.startsWith('.tran') || lower.startsWith('tran ')) analysisType = 'tran';
                    else if (lower.startsWith('.dc') || lower.startsWith('dc ')) analysisType = 'dc';
                    else if (lower === '.op' || lower.startsWith('.op ') || lower === 'op') analysisType = 'op';

                    // Analysis commands (.ac, .tran, .dc, .op) are stripped of their dot
                    // and placed in the .control block using ngspice interactive syntax.
                    // Other dot-directives (.param, .model, .include, etc.) stay in the body.
                    const isAnalysis = lower === '.op' || lower.startsWith('.op ') ||
                                       lower.startsWith('.ac ') || lower.startsWith('.tran ') ||
                                       lower.startsWith('.dc ');
                    if (isAnalysis) {
                        controlLines.push(line.slice(1)); // strip leading dot
                    } else if (line.startsWith('.')) {
                        bodyLines.push(line);
                    } else {
                        controlLines.push(line);
                    }
                }
            });
        }

        lines.push('* Simulation');
        lines.push(...this._resolveSimulationOptions(directives));
        if (bodyLines.length > 0) {
            lines.push(...bodyLines);
        } else if (controlLines.length === 0) {
            // Default to operating point if no directives specified
            lines.push('.op');
        }

        // The shared library API requires a .control block to trigger execution
        lines.push('.control');
        if (controlLines.length > 0) {
            // User-supplied control commands (e.g. ac, alter, tran without leading dot)
            lines.push(...controlLines);
        } else {
            lines.push('run');
        }
        lines.push('.endc');
        
        lines.push('.end');

        return {
            netlist: lines.join('\n'),
            netMap,
            netNames,
            probeInfo,
            analysisType,
            runtimeSignals
        };
    }

    /**
     * Build probe information array mapping probe labels to net names or current sources
     * @param {Map<number, string>} netMap
     * @param {Map<string, {sourceName: string, positiveNet: string, senseNet: string}>} [currentProbeMeta]
     * @returns {Array<{label: string, node?: string, nodeId?: number, color: string, type: string, sourceName?: string, isGround?: boolean}>}
     */
    _buildProbeInfo(netMap, currentProbeMeta = new Map()) {
        if (!this.probeManager) return [];
        
        const probeData = this.probeManager.getProbeData();
        const probeInfo = [];
        
        for (const probe of probeData) {
            const type = probe.type || 'voltage';
            if (type === 'current') {
                const meta = currentProbeMeta.get(probe.id);
                if (!meta) continue;
                probeInfo.push({
                    label: probe.label,
                    node: meta.positiveNet,
                    nodeId: probe.nodeId,
                    type: 'current',
                    sourceName: meta.sourceName,
                    color: probe.color || '#3b82f6'
                });
                continue;
            }

            if (probe.nodeId !== null) {
                const netName = netMap.get(probe.nodeId);
                if (netName) {
                    // Include all probes, even ground (will show 0V)
                    probeInfo.push({
                        label: probe.label,
                        node: netName,
                        nodeId: probe.nodeId,
                        isGround: netName === '0',
                        type: 'voltage',
                        color: probe.color || '#3b82f6'
                    });
                }
            }
        }
        
        return probeInfo;
    }

    /**
     * Split nets and create virtual voltage sources for current probes
     * @param {Map<number, string>} netMap
     * @returns {{ currentProbeLines: string[], currentProbeMeta: Map<string, {sourceName: string, positiveNet: string, senseNet: string}> }}
     */
    _processCurrentProbes(netMap) {
        const result = {
            currentProbeLines: [],
            currentProbeMeta: new Map()
        };

        if (!this.probeManager) return result;

        const probeData = this.probeManager.getProbeData();
        if (!Array.isArray(probeData) || probeData.length === 0) return result;

        const existingNetNames = new Set(netMap.values());
        const existingDesignators = new Set(
            this.componentManager.components
                .map(comp => comp?.meta?.designatorText || comp?.name || comp?.id)
                .filter(Boolean)
        );

        let counter = 1;

        for (const probe of probeData) {
            if ((probe.type || 'voltage') !== 'current') continue;
            if (probe.nodeId === null || probe.nodeId === undefined) continue;

            const originalNet = netMap.get(probe.nodeId);
            if (!originalNet || originalNet === '0') continue;

            const safeLabel = this._sanitizeIdentifier(probe.label, `I${counter}`, { allowLeadingDigit: true });
            const sourceBase = this._sanitizeIdentifier(`V_IPROBE_${safeLabel}`, `V_IPROBE_${counter}`);
            const sourceName = this._makeUniqueName(sourceBase, existingDesignators);

            const senseNetBase = this._sanitizeIdentifier(`${originalNet}_IP${counter}`, `${originalNet}_IP`, { allowLeadingDigit: true });
            const senseNet = this._makeUniqueName(senseNetBase, existingNetNames);

            // Pick the downstream side of the net to move onto the sense node
            const senseNodes = this._selectSenseSideNodes(probe);

            // Ensure we move at least the probe's attachment node so the sense net is used
            if (senseNodes.size === 0) {
                senseNodes.add(probe.nodeId);
            }

            for (const nodeId of senseNodes) {
                netMap.set(nodeId, senseNet);
            }

            result.currentProbeLines.push(`${sourceName} ${originalNet} ${senseNet} 0`);
            result.currentProbeMeta.set(probe.id, { sourceName, positiveNet: originalNet, senseNet });

            counter++;
        }

        return result;
    }

    /**
     * Decide which side of a probed net should be moved to the sense node
     * @param {{ nodeId: number, segmentId?: string | null }} probe
     * @returns {Set<number>} Node IDs to reassign to the sense net
     */
    _selectSenseSideNodes(probe) {
        const senseNodes = new Set();
        const probeNodeId = probe.nodeId;
        if (probeNodeId === null || probeNodeId === undefined) return senseNodes;

        // If the probe snapped to a specific segment, split the graph across that segment
        const segmentId = probe.segmentId || probe.connectedSegmentId || null;
        const segment = segmentId ? this.wireGraph.getSegment(segmentId) : null;
        if (segment) {
            const blocked = new Set([segment.id]);
            const sideA = this._collectNodesFrom(segment.nodeId1, blocked);
            const sideB = this._collectNodesFrom(segment.nodeId2, blocked);
            if (this._areSetsEqual(sideA, sideB)) {
                return new Set([segment.nodeId2]);
            }
            return this._pickPreferredSide(sideA, sideB);
        }

        // Otherwise, try to split along one of the adjacent connections
        const neighbors = this.wireGraph.getConnectedNodes(probeNodeId) || [];
        let bestSide = null;
        let bestScore = null;

        for (const neighbor of neighbors) {
            const segId = `${Math.min(probeNodeId, neighbor)}-${Math.max(probeNodeId, neighbor)}`;
            const side = this._collectNodesFrom(neighbor, new Set([segId]));
            const score = this._scoreNodeSet(side);
            if (!bestSide || this._isBetterSide(score, bestScore)) {
                bestSide = side;
                bestScore = score;
            }
        }
        if (bestSide && bestSide.has(probeNodeId)) {
            const trimmed = new Set([...bestSide].filter(id => id !== probeNodeId));
            if (trimmed.size > 0) {
                return trimmed;
            }
        }
        return bestSide || senseNodes;
    }

    /**
     * Breadth-first collect nodes reachable from a starting node while optionally excluding segments
     * @param {number} startNodeId
     * @param {Set<string>} blockedSegmentIds
     * @returns {Set<number>}
     */
    _collectNodesFrom(startNodeId, blockedSegmentIds = new Set()) {
        const visited = new Set();
        const queue = [startNodeId];

        while (queue.length > 0) {
            const nodeId = queue.shift();
            if (visited.has(nodeId)) continue;
            visited.add(nodeId);

            const segments = this.wireGraph.getSegmentsForNode(nodeId);
            for (const segment of segments) {
                if (blockedSegmentIds.has(segment.id)) continue;
                const otherId = segment.nodeId1 === nodeId ? segment.nodeId2 : segment.nodeId1;
                if (!visited.has(otherId)) {
                    queue.push(otherId);
                }
            }
            for (const linkedId of this._netFlagLinks.get(nodeId) ?? []) {
                if (!visited.has(linkedId)) {
                    queue.push(linkedId);
                }
            }
        }

        return visited;
    }

    _areSetsEqual(a, b) {
        if (a.size !== b.size) return false;
        for (const value of a) {
            if (!b.has(value)) return false;
        }
        return true;
    }

    _pickPreferredSide(sideA, sideB) {
        const scoreA = this._scoreNodeSet(sideA);
        const scoreB = this._scoreNodeSet(sideB);
        if (this._isBetterSide(scoreA, scoreB)) return sideA;
        if (this._isBetterSide(scoreB, scoreA)) return sideB;
        // Fallback: prefer the larger side so we definitely include loads
        return sideB.size > sideA.size ? sideB : sideA;
    }

    _isBetterSide(candidateScore, currentScore) {
        if (!currentScore) return true;
        if (candidateScore.driverCount !== currentScore.driverCount) {
            return candidateScore.driverCount < currentScore.driverCount;
        }
        if (candidateScore.componentCount !== currentScore.componentCount) {
            return candidateScore.componentCount > currentScore.componentCount;
        }
        if (candidateScore.pinCount !== currentScore.pinCount) {
            return candidateScore.pinCount > currentScore.pinCount;
        }
        return candidateScore.size > currentScore.size;
    }

    _scoreNodeSet(nodeSet) {
        let driverCount = 0;
        let componentCount = 0;
        let pinCount = 0;

        for (const component of this.componentManager.components) {
            if (this._isNetFlag(component)) continue;
            const pinMap = this.componentManager.pinNodeIdsByComponent.get(component.id);
            if (!pinMap) continue;

            let touches = false;
            for (const nodeId of pinMap.values()) {
                if (nodeSet.has(nodeId)) {
                    touches = true;
                    pinCount++;
                }
            }

            if (touches) {
                componentCount++;
                if (this._isDriverComponent(component)) {
                    driverCount++;
                }
            }
        }

        return {
            driverCount,
            componentCount,
            pinCount,
            size: nodeSet.size
        };
    }

    _isDriverComponent(component) {
        const definition = component.meta?.definition;
        const designator = component.meta?.designatorText || component.name || component.id;
        const spiceType = definition?.spiceType || this._guessSpiceType(designator);
        return spiceType === 'voltage' || spiceType === 'current';
    }

    /**
     * Build a map from wire node IDs to net names
     * Groups connected nodes into nets and assigns net names: ground nets become '0',
     * nets carrying a net flag take the flag's name, and the rest are numbered.
     * @returns {Map<number, string>} Map of nodeId -> net name
     */
    _buildNetMap() {
        const netMap = new Map();
        const visited = new Set();
        let netNumber = 1;

        // Get all nodes including component pins
        const allNodeIds = new Set(this.wireGraph.getAllNodes().map(n => n.id));

        // Several pins can share one node (e.g. a flag dropped directly on a resistor pin)
        const pinOwners = new Map(); // nodeId -> components with a pin on that node
        const flagNames = new Set(); // lowercase names claimed by flags; numbered nets skip these
        for (const component of this.componentManager.components) {
            const pinMap = this.componentManager.pinNodeIdsByComponent.get(component.id);
            if (pinMap) {
                for (const nodeId of pinMap.values()) {
                    allNodeIds.add(nodeId);
                    if (!pinOwners.has(nodeId)) pinOwners.set(nodeId, []);
                    pinOwners.get(nodeId).push(component);
                }
            }
            const flagName = this._getNetFlagName(component);
            if (flagName) flagNames.add(flagName.toLowerCase());
        }

        // Flood fill to find connected nets
        for (const nodeId of allNodeIds) {
            if (visited.has(nodeId)) continue;

            const connectedNodes = this._getConnectedNodes(nodeId, visited);

            // Ground wins; otherwise use a flag name if the net carries one
            let isGround = false;
            const namesOnNet = [];
            for (const id of connectedNodes) {
                for (const component of pinOwners.get(id) ?? []) {
                    if (component.meta?.isGround) isGround = true;
                    const flagName = this._getNetFlagName(component);
                    if (flagName) namesOnNet.push(flagName);
                }
            }

            let netName;
            if (isGround || namesOnNet.some(name => GROUND_NET_ALIASES.has(name.toLowerCase()))) {
                netName = '0';
            } else if (namesOnNet.length > 0) {
                // Differently named flags wired together: pick one name deterministically
                netName = namesOnNet.sort((a, b) => a.localeCompare(b))[0];
            } else {
                while (flagNames.has(`${netNumber}`)) netNumber++;
                netName = `${netNumber}`;
                netNumber++;
            }

            // Assign the net name to all nodes in this connected group
            for (const id of connectedNodes) {
                netMap.set(id, netName);
            }
        }

        return netMap;
    }

    /**
     * Link the pins of net flags that share a name (case-insensitive, like SPICE nodes)
     * so connectivity walks treat them as wired together.
     * @returns {Map<number, number[]>} pin nodeId -> pin nodeIds of other flags with the same name
     */
    _buildNetFlagLinks() {
        const nodesByName = new Map();
        for (const component of this.componentManager.components) {
            const name = this._getNetFlagName(component);
            if (!name) continue;
            const pinMap = this.componentManager.pinNodeIdsByComponent.get(component.id);
            if (!pinMap) continue;
            const key = name.toLowerCase();
            if (!nodesByName.has(key)) nodesByName.set(key, []);
            nodesByName.get(key).push(...pinMap.values());
        }

        const links = new Map();
        for (const nodeIds of nodesByName.values()) {
            for (const nodeId of nodeIds) {
                links.set(nodeId, nodeIds.filter(id => id !== nodeId));
            }
        }
        return links;
    }

    _isNetFlag(component) {
        return Boolean(component?.meta?.isNetFlag || component?.meta?.definition?.isNetFlag);
    }

    /**
     * @param {import('./Component.js').Component | null} component
     * @returns {string | null} SPICE-safe net name, or null if not a (named) net flag
     */
    _getNetFlagName(component) {
        if (!this._isNetFlag(component)) return null;
        return this._sanitizeIdentifier(component.meta?.designatorText, null, { allowLeadingDigit: true }) || null;
    }

    /**
     * Flood fill to get all nodes connected to a starting node
     * @param {number} startNodeId
     * @param {Set<number>} visited
     * @returns {Set<number>}
     */
    _getConnectedNodes(startNodeId, visited) {
        const connected = new Set();
        const queue = [startNodeId];

        while (queue.length > 0) {
            const nodeId = queue.shift();
            if (visited.has(nodeId)) continue;

            visited.add(nodeId);
            connected.add(nodeId);

            // Get all segments connected to this node
            const segments = this.wireGraph.getSegmentsForNode(nodeId);
            for (const segment of segments) {
                const otherId = segment.nodeId1 === nodeId ? segment.nodeId2 : segment.nodeId1;
                if (!visited.has(otherId)) {
                    queue.push(otherId);
                }
            }
            for (const linkedId of this._netFlagLinks.get(nodeId) ?? []) {
                if (!visited.has(linkedId)) {
                    queue.push(linkedId);
                }
            }
        }

        return connected;
    }

    /**
     * Generate SPICE lines for each component
     * @param {Map<number, string>} netMap
     * @returns {string[]}
     */
    _generateComponentLines(netMap) {
        const lines = [];

        for (const component of this.componentManager.components) {
            // Ground symbols and net flags only name nets; they emit no element
            if (component.meta?.isGround || this._isNetFlag(component)) continue;

            const line = this._generateComponentLine(component, netMap);
            if (line) {
                lines.push(line);
            }
        }

        return lines;
    }

    /**
     * Generate a single SPICE line for a component
     * @param {import('./Component.js').Component} component
     * @param {Map<number, string>} netMap
     * @returns {string | null}
     */
    _generateComponentLine(component, netMap) {
        const definition = component.meta?.definition;
        const designator = component.meta?.designatorText || component.name || component.id;
        const isSubcircuit = definition?.componentType === 'subcircuit';
        const value = isSubcircuit ? '' : (component.meta?.valueText || definition?.defaultValue || '');

        // Get pin connections
        const pinMap = this.componentManager.pinNodeIdsByComponent.get(component.id);
        if (!pinMap) return null;

        const pinIds = Array.from(pinMap.keys());
        const netNames = pinIds.map(pinId => {
            const nodeId = pinMap.get(pinId);
            return netMap.get(nodeId) || '0';
        });

        // Generate based on component type
        const spiceType = definition?.spiceType
            || (isSubcircuit ? 'subcircuit' : this._guessSpiceType(designator));
        
        if (!spiceType) return null;

        const modelInfo = spiceType === 'subcircuit' ? null : this._resolveModelInfo(component);

        // A label like "OPA1656_2" must still read as an X element, not an O (LTRA) line
        const letter = ELEMENT_LETTERS[spiceType];
        const elementName = letter && designator.charAt(0).toUpperCase() !== letter
            ? `${letter}${designator}`
            : designator;

        // Format: [designator] [node1] [node2] ... [value/model]
        let line = `${elementName} ${netNames.join(' ')}`;

        // Inline overrides take precedence over defaults
        if (modelInfo?.inlineOverride) {
            line += ` ${modelInfo.inlineOverride}`;
            return line;
        }

        // Use appropriate default based on component type
        switch (spiceType) {
            case 'subcircuit': {
                const subcktName = definition?.subcircuit?.name || '';
                if (!subcktName) return null;
                line += ` ${subcktName}`;
                const args = this._buildSubcircuitArgs(component);
                if (args.length > 0) {
                    line += ` ${args.join(' ')}`;
                }
                break;
            }
            case 'voltage':
                // Voltage sources need DC/AC specification
                line += value ? ` ${value}` : ' DC 0';
                break;
            case 'current':
                // Current sources
                line += value ? ` ${value}` : ' DC 0';
                break;
            case 'diode':
            case 'bjt':
            case 'mosfet':
            case 'jfet': {
                // Semiconductor devices need model names
                const modelName = modelInfo.modelName || value || `${designator}_MODEL`;
                line += ` ${modelName}`;
                break;
            }
            case 'resistor':
            case 'capacitor':
            case 'inductor':
                // Passive components just need value
                line += value ? ` ${value}` : ' 1k';
                break;
            default:
                line += value ? ` ${value}` : '';
        }

        return line;
    }

    /**
     * Guess SPICE component type from designator prefix
     * @param {string} designator
     * @returns {string | null}
     */
    _guessSpiceType(designator) {
        const prefix = designator.charAt(0).toUpperCase();
        const typeMap = {
            'R': 'resistor',
            'C': 'capacitor',
            'L': 'inductor',
            'V': 'voltage',
            'I': 'current',
            'D': 'diode',
            'Q': 'bjt',
            'M': 'mosfet',
            'J': 'jfet',
            'X': 'subcircuit'
        };
        return typeMap[prefix] || null;
    }

    _resolveModelInfo(component) {
        const definitionModels = Array.isArray(component.meta?.definition?.models) ? component.meta.definition.models : [];
        const normalizedModels = definitionModels
            .map((entry, index) => this._normalizeModelEntry(entry, index))
            .filter(Boolean);

        const selectedName = component.meta?.selectedModelName;
        let chosenModel = null;
        if (normalizedModels.length > 0) {
            if (selectedName) {
                chosenModel = normalizedModels.find(entry => entry.name === selectedName) || null;
            }
            if (!chosenModel) {
                chosenModel = normalizedModels[0];
            }
        }

        const rawSpiceModel = typeof component.meta?.spiceModel === 'string' ? component.meta.spiceModel.trim() : '';
        const rawCustomModel = typeof component.meta?.customModelStatement === 'string' ? component.meta.customModelStatement.trim() : '';

        const spiceIsModel = rawSpiceModel.toLowerCase().startsWith('.model');
        const normalizedCustomModel = rawCustomModel.toLowerCase().startsWith('.model') ? rawCustomModel : '';
        const customModelStatement = normalizedCustomModel || (spiceIsModel ? rawSpiceModel : '');
        const inlineOverride = !spiceIsModel && rawSpiceModel ? rawSpiceModel : '';

        if (customModelStatement) {
            const modelName = this._extractModelName(customModelStatement) ||
                chosenModel?.name ||
                component.meta?.valueText ||
                component.meta?.definition?.defaultValue ||
                `${component.meta?.designatorText || component.name || component.id}_MODEL`;

            return {
                modelName,
                modelStatement: customModelStatement,
                inlineOverride: inlineOverride || null
            };
        }

        if (chosenModel) {
            return {
                modelName: chosenModel.name,
                modelStatement: chosenModel.model,
                inlineOverride: inlineOverride || null
            };
        }

        return {
            modelName: null,
            modelStatement: null,
            inlineOverride: inlineOverride || null
        };
    }

    _normalizeModelEntry(entry, index = 0) {
        const modelText = typeof entry?.model === 'string' ? entry.model.trim() : '';
        if (!modelText) return null;
        const name = (typeof entry?.name === 'string' && entry.name.trim())
            ? entry.name.trim()
            : this._extractModelName(modelText) || `Model${index + 1}`;
        return { name, model: modelText };
    }

    _extractModelName(statement = '') {
        if (typeof statement !== 'string') return '';
        const match = statement.match(/\.model\s+([^\s]+)/i);
        return match ? match[1] : '';
    }

    /**
     * Collect custom SPICE models from components
     * @returns {string[]}
     */
    _collectModels() {
        const seen = new Set();
        const models = [];
        for (const component of this.componentManager.components) {
            const { modelStatement } = this._resolveModelInfo(component);
            const statement = typeof modelStatement === 'string' ? modelStatement.trim() : '';
            if (!statement || !statement.toLowerCase().startsWith('.model')) continue;
            const normalizedKey = statement.replace(/\s+/g, ' ').toLowerCase();
            if (seen.has(normalizedKey)) continue;
            seen.add(normalizedKey);
            models.push(statement);
        }
        return models;
    }

    _collectSubcircuits() {
        const seen = new Set();
        const blocks = [];
        for (const component of this.componentManager.components) {
            const descriptor = component.meta?.definition?.subcircuit;
            const name = typeof descriptor?.name === 'string' ? descriptor.name.trim() : '';
            const rawDefinition = typeof descriptor?.definition === 'string' ? descriptor.definition.trim() : '';
            const overridden = typeof component.meta?.customSubcircuitDefinition === 'string'
                ? resolveSubcircuitOverride(rawDefinition, component.meta.customSubcircuitDefinition)
                : '';
            const definition = overridden || rawDefinition;
            if (!name || !definition) continue;
            const key = `${name.toLowerCase()}::${definition.replace(/\s+/g, ' ').toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const lines = definition.split(/\r?\n/).map(line => line.replace(/\s+$/u, ''));
            blocks.push(lines);
        }
        return blocks;
    }

    _buildSubcircuitArgs(component) {
        const args = component?.meta?.subcircuitArgs;
        if (!args || typeof args !== 'object') return [];
        return Object.entries(args)
            .filter(([name, val]) => Boolean(name) && val !== undefined && val !== null && String(val).trim() !== '')
            .map(([name, val]) => `${name}=${val}`);
    }

    /**
     * Resolve control signals for wrdata command
     * Prioritizes probe-specified nodes, falls back to all nets if no probes
     * Excludes ground (node 0) since v(0) is not a valid SPICE vector
     * @param {string[] | null} controlSignals - Explicit signals if provided
     * @param {string[]} netNames - All available net names
     * @param {Array<{label: string, node: string, isGround?: boolean}>} probeInfo - Probe information
     * @returns {string[]}
     */
    _resolveControlSignals(controlSignals, netNames, probeInfo = []) {
        // If explicit signals provided, use them
        if (Array.isArray(controlSignals) && controlSignals.length > 0) {
            return controlSignals
                .map(signal => signal?.trim())
                .filter(Boolean);
        }

        // If probes are placed, only output probed nodes (excluding ground)
        if (probeInfo && probeInfo.length > 0) {
            return probeInfo
                .map(probe => {
                    if (probe.type === 'current' && probe.sourceName) {
                        return `i(${probe.sourceName})`;
                    }
                    if (!probe.node || probe.isGround || probe.node === '0') return null;
                    return `v(${probe.node})`;
                })
                .filter(Boolean);
        }

        // Fall back to all nets if no probes (excluding ground)
        if (netNames.length === 0) return [];
        return netNames
            .filter(name => name !== '0')
            .map(name => `v(${name})`);
    }

    _resolveSimulationOptions(directives = []) {
        const directiveTexts = (Array.isArray(directives) ? directives : [])
            .map(entry => (entry?.text || entry || '').trim())
            .filter(Boolean);

        return DEFAULT_SIMULATION_OPTIONS.filter(optionLine => {
            const optionKey = optionLine.split(/\s+/)[1]?.split('=')[0]?.toLowerCase();
            if (!optionKey) return true;
            return !directiveTexts.some(text => {
                const normalized = text.toLowerCase();
                return normalized.startsWith('.options') && normalized.includes(optionKey);
            });
        });
    }

    _hasDirective(directives = [], directiveName = '') {
        const normalizedName = directiveName.trim().toLowerCase();
        if (!normalizedName) return false;

        return (Array.isArray(directives) ? directives : []).some(entry => {
            const text = (entry?.text || entry || '').trim().toLowerCase();
            return text.startsWith(normalizedName);
        });
    }

    _sanitizeIdentifier(name, fallback, options = {}) {
        const { allowLeadingDigit = false } = options;
        const raw = (name || '').toString().trim();
        const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, '_');
        const base = cleaned || fallback;
        if (!allowLeadingDigit && /^\d/.test(base)) {
            return `_${base}`;
        }
        return base;
    }

    _makeUniqueName(base, usedSet) {
        let candidate = base;
        let suffix = 1;
        while (usedSet.has(candidate)) {
            candidate = `${base}_${suffix}`;
            suffix++;
        }
        usedSet.add(candidate);
        return candidate;
    }
}
