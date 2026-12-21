/**
 * WireGraph - Data model for wire topology in a circuit schematic
 * 
 * Stores nodes (points with x, y, id) and segments (connections between two node IDs).
 * All segments are orthogonal (horizontal or vertical only).
 * This class is pure data - no rendering or DOM references.
 */

export class WireGraph {
    constructor() {
        // Map of node ID -> { id, x, y }
        this.nodes = new Map();
        
        // Map of segment ID -> { id, nodeId1, nodeId2 }
        // Segment ID is normalized as "min-max" of node IDs
        this.segments = new Map();
        
        // Counter for generating unique node IDs
        this._nextNodeId = 1;

        // Optional hook, set by the component manager: returns the Set of node IDs
        // that are pins of placed components. Without it, every node flagged
        // isComponentPin is trusted.
        this.getLivePinIds = null;

        // Optional hook, set by the editor: returns node IDs that probes sit on,
        // so cleanup never removes wire carrying a probe
        this.getProbeNodeIds = null;

        // Optional callback: (pieceCount) after cleanup removed stray wire too short
        // to see, so the editor can tell the user
        this.onTinyStrayWiresRemoved = null;
    }
    
    // ==================== Node Operations ====================
    
    /**
     * Add a node at the given position. If a node already exists at that location,
     * return the existing node's ID instead.
     * @param {number} x 
     * @param {number} y 
     * @param {{ merge?: boolean }} [options] - merge: false always makes a new node, even
     *   where one already sits (for items placed on top of the circuit before they settle)
     * @returns {number} Node ID
     */
    addNode(x, y, { merge = true } = {}) {
        // Check for existing node at this location
        const existing = merge ? this.getNodeAt(x, y, 0.001) : null;
        if (existing) {
            return existing.id;
        }
        
        const id = this._nextNodeId++;
        this.nodes.set(id, { id, x, y });
        return id;
    }
    
    /**
     * Get a node by ID
     * @param {number} id 
     * @returns {{ id: number, x: number, y: number } | undefined}
     */
    getNode(id) {
        return this.nodes.get(id);
    }
    
    /**
     * Update a node's position
     * @param {number} id 
     * @param {number} x 
     * @param {number} y 
     */
    updateNode(id, x, y) {
        const node = this.nodes.get(id);
        if (node) {
            node.x = x;
            node.y = y;
        }
    }
    
    /**
     * Remove a node and all connected segments
     * @param {number} id 
     */
    removeNode(id) {
        if (!this.nodes.has(id)) return;
        
        // Remove all segments connected to this node
        const connectedSegments = this.getSegmentsForNode(id);
        for (const segment of connectedSegments) {
            this.segments.delete(segment.id);
        }
        
        this.nodes.delete(id);
    }
    
    /**
     * Find a node near the given point within tolerance
     * @param {number} x 
     * @param {number} y 
     * @param {number} tolerance 
     * @returns {{ id: number, x: number, y: number } | null}
     */
    getNodeAt(x, y, tolerance = 5) {
        for (const node of this.nodes.values()) {
            const dx = node.x - x;
            const dy = node.y - y;
            if (Math.sqrt(dx * dx + dy * dy) <= tolerance) {
                return node;
            }
        }
        return null;
    }
    
    /**
     * Get all nodes
     * @returns {Array<{ id: number, x: number, y: number }>}
     */
    getAllNodes() {
        return Array.from(this.nodes.values());
    }
    
    /**
     * Get node IDs connected to the given node
     * @param {number} nodeId 
     * @returns {number[]}
     */
    getConnectedNodes(nodeId) {
        const connected = [];
        for (const segment of this.segments.values()) {
            if (segment.nodeId1 === nodeId) {
                connected.push(segment.nodeId2);
            } else if (segment.nodeId2 === nodeId) {
                connected.push(segment.nodeId1);
            }
        }
        return connected;
    }
    
    // ==================== Segment Operations ====================
    
    /**
     * Create a normalized segment ID from two node IDs
     * @param {number} nodeId1 
     * @param {number} nodeId2 
     * @returns {string}
     */
    _makeSegmentId(nodeId1, nodeId2) {
        const min = Math.min(nodeId1, nodeId2);
        const max = Math.max(nodeId1, nodeId2);
        return `${min}-${max}`;
    }
    
    /**
     * Add a segment between two nodes. No-op if segment already exists.
     * @param {number} nodeId1 
     * @param {number} nodeId2 
     * @returns {string | null} Segment ID if created, null if already exists or invalid
     */
    addSegment(nodeId1, nodeId2) {
        if (nodeId1 === nodeId2) return null;
        if (!this.nodes.has(nodeId1) || !this.nodes.has(nodeId2)) return null;
        
        const segmentId = this._makeSegmentId(nodeId1, nodeId2);
        if (this.segments.has(segmentId)) return null;
        
        this.segments.set(segmentId, {
            id: segmentId,
            nodeId1: Math.min(nodeId1, nodeId2),
            nodeId2: Math.max(nodeId1, nodeId2)
        });
        
        return segmentId;
    }
    
    /**
     * Remove a segment between two nodes
     * @param {number} nodeId1 
     * @param {number} nodeId2 
     */
    removeSegment(nodeId1, nodeId2) {
        const segmentId = this._makeSegmentId(nodeId1, nodeId2);
        this.segments.delete(segmentId);
    }
    
    /**
     * Get a segment by its ID
     * @param {string} segmentId 
     * @returns {{ id: string, nodeId1: number, nodeId2: number } | undefined}
     */
    getSegment(segmentId) {
        return this.segments.get(segmentId);
    }
    
    /**
     * Get all segments
     * @returns {Array<{ id: string, nodeId1: number, nodeId2: number }>}
     */
    getAllSegments() {
        return Array.from(this.segments.values());
    }
    
    /**
     * Get all segments connected to a node
     * @param {number} nodeId 
     * @returns {Array<{ id: string, nodeId1: number, nodeId2: number }>}
     */
    getSegmentsForNode(nodeId) {
        const result = [];
        for (const segment of this.segments.values()) {
            if (segment.nodeId1 === nodeId || segment.nodeId2 === nodeId) {
                result.push(segment);
            }
        }
        return result;
    }
    
    /**
     * Find a segment near the given point within tolerance
     * @param {number} x 
     * @param {number} y 
     * @param {number} tolerance 
     * @returns {{ segment: { id: string, nodeId1: number, nodeId2: number }, distance: number } | null}
     */
    getSegmentAt(x, y, tolerance = 5) {
        let closest = null;
        let closestDistance = tolerance;
        
        for (const segment of this.segments.values()) {
            const node1 = this.nodes.get(segment.nodeId1);
            const node2 = this.nodes.get(segment.nodeId2);
            if (!node1 || !node2) continue;
            
            const distance = this._pointToSegmentDistance(x, y, node1.x, node1.y, node2.x, node2.y);
            if (distance < closestDistance) {
                closestDistance = distance;
                closest = { segment, distance };
            }
        }
        
        return closest;
    }
    
    /**
     * Calculate distance from a point to a line segment
     * @private
     */
    _pointToSegmentDistance(px, py, x1, y1, x2, y2) {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const lengthSquared = dx * dx + dy * dy;
        
        if (lengthSquared === 0) {
            // Segment is a point
            return Math.sqrt((px - x1) ** 2 + (py - y1) ** 2);
        }
        
        // Project point onto line, clamped to segment
        let t = ((px - x1) * dx + (py - y1) * dy) / lengthSquared;
        t = Math.max(0, Math.min(1, t));
        
        const projX = x1 + t * dx;
        const projY = y1 + t * dy;
        
        return Math.sqrt((px - projX) ** 2 + (py - projY) ** 2);
    }
    
    /**
     * Split a segment at a point, inserting a new node
     * @param {string} segmentId 
     * @param {number} x 
     * @param {number} y 
     * @returns {number | null} New node ID, or null if failed
     */
    splitSegment(segmentId, x, y) {
        const segment = this.segments.get(segmentId);
        if (!segment) return null;
        
        const node1 = this.nodes.get(segment.nodeId1);
        const node2 = this.nodes.get(segment.nodeId2);
        if (!node1 || !node2) return null;
        
        // For orthogonal segments, snap the split point to the segment line
        let snapX = x;
        let snapY = y;
        
        if (node1.x === node2.x) {
            // Vertical segment - snap X to segment
            snapX = node1.x;
        } else if (node1.y === node2.y) {
            // Horizontal segment - snap Y to segment
            snapY = node1.y;
        }
        
        // Remove old segment
        this.segments.delete(segmentId);
        
        // Create new node at split point
        const newNodeId = this.addNode(snapX, snapY);
        
        // Create two new segments
        this.addSegment(segment.nodeId1, newNodeId);
        this.addSegment(newNodeId, segment.nodeId2);
        
        return newNodeId;
    }
    
    /**
     * If a node has exactly 2 connections that are collinear, remove the node
     * and join the segments into one.
     * @param {number} nodeId 
     * @returns {boolean} True if node was merged
     */
    mergeCollinearSegments(nodeId) {
        const node = this.nodes.get(nodeId);
        if (!node) return false;
        if (node.isComponentPin) return false; // Never collapse through a component pin
        
        const connectedIds = this.getConnectedNodes(nodeId);
        if (connectedIds.length !== 2) return false;
        
        const node1 = this.nodes.get(connectedIds[0]);
        const node2 = this.nodes.get(connectedIds[1]);
        if (!node1 || !node2) return false;
        
        // Check if they're collinear (both horizontal or both vertical)
        const isCollinear = 
            (node1.x === node.x && node2.x === node.x) ||  // Vertical line
            (node1.y === node.y && node2.y === node.y);    // Horizontal line
        
        if (!isCollinear) return false;
        
        // Remove the two segments
        this.removeSegment(nodeId, connectedIds[0]);
        this.removeSegment(nodeId, connectedIds[1]);
        
        // Remove the node
        this.nodes.delete(nodeId);
        
        // Create direct segment between the two remaining nodes
        this.addSegment(connectedIds[0], connectedIds[1]);
        
        return true;
    }
    
    // ==================== Cleanup Operations ====================
    
    /**
     * Merge all nodes at the same location
     */
    mergeCoincidentNodes() {
        const nodeArray = Array.from(this.nodes.values());
        const merged = new Map(); // old ID -> new ID
        
        for (let i = 0; i < nodeArray.length; i++) {
            const nodeA = nodeArray[i];
            if (merged.has(nodeA.id)) continue;
            
            for (let j = i + 1; j < nodeArray.length; j++) {
                const nodeB = nodeArray[j];
                if (merged.has(nodeB.id)) continue;
                
                if (Math.abs(nodeA.x - nodeB.x) < 0.001 && Math.abs(nodeA.y - nodeB.y) < 0.001) {
                    if (nodeB.isComponentPin && !nodeA.isComponentPin) {
                        // Keep the pin's node: its component's pin map refers to that ID,
                        // and deleting it would cut the pin off from its net
                        merged.set(nodeA.id, nodeB.id);
                        break;
                    }
                    if (!nodeA.isComponentPin && nodeB.isBend) {
                        nodeA.isBend = true;
                    }
                    merged.set(nodeB.id, nodeA.id);
                }
            }
        }

        const resolve = (id) => {
            while (merged.has(id)) id = merged.get(id);
            return id;
        };

        // Update all segments to use new node IDs
        const segmentsToUpdate = [];
        for (const segment of this.segments.values()) {
            const newId1 = resolve(segment.nodeId1);
            const newId2 = resolve(segment.nodeId2);
            if (newId1 !== segment.nodeId1 || newId2 !== segment.nodeId2) {
                segmentsToUpdate.push({
                    oldId: segment.id,
                    newNodeId1: newId1,
                    newNodeId2: newId2
                });
            }
        }
        
        for (const update of segmentsToUpdate) {
            this.segments.delete(update.oldId);
            if (update.newNodeId1 !== update.newNodeId2) {
                this.addSegment(update.newNodeId1, update.newNodeId2);
            }
        }
        
        // Remove merged nodes
        for (const oldId of merged.keys()) {
            this.nodes.delete(oldId);
        }
    }
    
    /**
     * Remove zero-length segments (where both endpoints are at the same location)
     */
    removeZeroLengthSegments() {
        const toRemove = [];
        for (const segment of this.segments.values()) {
            const node1 = this.nodes.get(segment.nodeId1);
            const node2 = this.nodes.get(segment.nodeId2);
            if (!node1 || !node2) {
                toRemove.push(segment.id);
                continue;
            }
            if (Math.abs(node1.x - node2.x) < 0.001 && Math.abs(node1.y - node2.y) < 0.001) {
                toRemove.push(segment.id);
            }
        }
        for (const id of toRemove) {
            this.segments.delete(id);
        }
    }
    
    /**
     * Merge all collinear segments (nodes with exactly 2 collinear connections)
     */
    mergeAllCollinearSegments() {
        let changed = true;
        while (changed) {
            changed = false;
            for (const node of this.nodes.values()) {
                if (this.mergeCollinearSegments(node.id)) {
                    changed = true;
                    break; // Restart since we modified the graph
                }
            }
        }
    }
    
    /**
     * Turn pin nodes whose component is gone back into plain wire nodes, so they
     * can be dragged, joined and pruned like any other wire node.
     */
    releaseStalePins() {
        const livePinIds = this.getLivePinIds?.();
        if (!livePinIds) return;
        for (const node of this.nodes.values()) {
            if (node.isComponentPin && !livePinIds.has(node.id)) {
                delete node.isComponentPin;
                delete node.componentId;
                delete node.pinId;
            }
        }
    }

    /**
     * Connect wire ends and bends that sit in the middle of another segment by
     * splitting that segment at them, as a schematic junction would. Component
     * pins are left alone: dropping a part across a wire must not short it out.
     */
    joinWireEndsToSegments() {
        const wired = new Set();
        for (const segment of this.segments.values()) {
            wired.add(segment.nodeId1);
            wired.add(segment.nodeId2);
        }

        // Splits only subdivide segments, so one pass over the nodes is enough
        for (const node of this.nodes.values()) {
            if (node.isComponentPin || !wired.has(node.id)) continue;
            for (const segment of Array.from(this.segments.values())) {
                if (segment.nodeId1 === node.id || segment.nodeId2 === node.id) continue;
                if (!this.segments.has(segment.id)) continue;
                const a = this.nodes.get(segment.nodeId1);
                const b = this.nodes.get(segment.nodeId2);
                if (!a || !b || !this._isStrictlyInside(node, a, b)) continue;
                this.segments.delete(segment.id);
                this.addSegment(segment.nodeId1, node.id);
                this.addSegment(node.id, segment.nodeId2);
            }
        }
    }

    _isStrictlyInside(p, a, b) {
        const eps = 0.001;
        if (Math.abs(a.x - b.x) < eps) {
            return Math.abs(p.x - a.x) < eps &&
                p.y > Math.min(a.y, b.y) + eps && p.y < Math.max(a.y, b.y) - eps;
        }
        if (Math.abs(a.y - b.y) < eps) {
            return Math.abs(p.y - a.y) < eps &&
                p.x > Math.min(a.x, b.x) + eps && p.x < Math.max(a.x, b.x) - eps;
        }
        return false;
    }

    /**
     * Remove nodes with no segments, other than component pins
     * (run releaseStalePins first so only pins of placed parts are spared).
     * Left behind by wire edits, such orphans sit invisibly under live wires and
     * capture clicks and probes meant for the wire.
     * @param {Iterable<number>} [keep] - node IDs to keep regardless (e.g. a wire being drawn)
     */
    removeOrphanNodes(keep = []) {
        const keepIds = new Set(keep);
        const wired = new Set();
        for (const segment of this.segments.values()) {
            wired.add(segment.nodeId1);
            wired.add(segment.nodeId2);
        }
        for (const node of Array.from(this.nodes.values())) {
            // Unwired pins of placed parts stay: wires attach to them later
            if (wired.has(node.id) || keepIds.has(node.id) || node.isComponentPin) continue;
            this.nodes.delete(node.id);
        }
    }

    /**
     * Find wires that do nothing electrically:
     * - floating pieces: connected wire groups that touch no component pin
     * - dead ends: runs of wire from a loose end back to the first pin or junction
     * Wire carrying one of the keep nodes (e.g. a probe's node) is never counted as a dead end.
     * @param {{ keep?: Iterable<number> }} [options]
     * @returns {{ floating: Array<{segmentIds: string[], nodeIds: number[]}>,
     *            deadEnds: Array<{segmentIds: string[], nodeIds: number[]}>,
     *            segmentIds: string[], count: number }}
     */
    findStrayWires({ keep = [] } = {}) {
        const keepIds = new Set(keep);
        const livePinIds = this.getLivePinIds?.();
        const isPin = (node) => !!node?.isComponentPin && (!livePinIds || livePinIds.has(node.id));

        // Adjacency: node id -> [{ other, segmentId }]
        const adjacency = new Map();
        for (const segment of this.segments.values()) {
            if (!this.nodes.has(segment.nodeId1) || !this.nodes.has(segment.nodeId2)) continue;
            for (const [a, b] of [[segment.nodeId1, segment.nodeId2], [segment.nodeId2, segment.nodeId1]]) {
                if (!adjacency.has(a)) adjacency.set(a, []);
                adjacency.get(a).push({ other: b, segmentId: segment.id });
            }
        }

        const floating = [];
        const deadEnds = [];
        const visited = new Set();

        for (const startId of adjacency.keys()) {
            if (visited.has(startId)) continue;

            // Gather one connected wire group
            const nodeIds = [];
            const segmentIds = new Set();
            const queue = [startId];
            visited.add(startId);
            while (queue.length) {
                const id = queue.shift();
                nodeIds.push(id);
                for (const { other, segmentId } of adjacency.get(id)) {
                    segmentIds.add(segmentId);
                    if (!visited.has(other)) {
                        visited.add(other);
                        queue.push(other);
                    }
                }
            }

            if (!nodeIds.some(id => isPin(this.nodes.get(id)))) {
                floating.push({ segmentIds: [...segmentIds], nodeIds });
                continue;
            }

            // Walk each loose end back to the first pin, junction or kept node
            for (const endId of nodeIds) {
                const endNode = this.nodes.get(endId);
                if (adjacency.get(endId).length !== 1 || isPin(endNode) || keepIds.has(endId)) continue;

                const runSegments = [];
                const runNodes = [endId];
                let prevId = null;
                let currentId = endId;
                let keepRun = false;
                while (true) {
                    const next = adjacency.get(currentId).find(edge => edge.other !== prevId);
                    if (!next) break;
                    runSegments.push(next.segmentId);
                    prevId = currentId;
                    currentId = next.other;
                    const node = this.nodes.get(currentId);
                    if (isPin(node) || adjacency.get(currentId).length !== 2) break;
                    if (keepIds.has(currentId)) {
                        keepRun = true;
                        break;
                    }
                    runNodes.push(currentId);
                }
                if (!keepRun && runSegments.length) {
                    deadEnds.push({ segmentIds: runSegments, nodeIds: runNodes });
                }
            }
        }

        const segmentIds = [...floating, ...deadEnds].flatMap(group => group.segmentIds);
        return { floating, deadEnds, segmentIds, count: floating.length + deadEnds.length };
    }

    /**
     * Remove stray wire too short to see or click: floating pieces and dead ends
     * whose total length is under maxLength (e.g. a sub-pixel stub left on a pin
     * by an off-grid edit). Stray wire never changes connectivity, so this is safe.
     * Wire carrying a keep node or a probe is left alone.
     * @param {{ keep?: Iterable<number>, maxLength?: number }} [options]
     * @returns {number} how many stray pieces were removed
     */
    removeTinyStrayWires({ keep = [], maxLength = 1 } = {}) {
        const keepIds = new Set(keep);
        for (const id of this.getProbeNodeIds?.() ?? []) {
            if (id !== null && id !== undefined) keepIds.add(id);
        }

        const { floating, deadEnds } = this.findStrayWires({ keep: keepIds });
        const groups = [
            // findStrayWires doesn't spare floating pieces with kept nodes; skip them here
            ...floating.filter(group => !group.nodeIds.some(id => keepIds.has(id))),
            ...deadEnds
        ];

        let removedPieces = 0;
        for (const group of groups) {
            let length = 0;
            for (const segmentId of group.segmentIds) {
                const segment = this.segments.get(segmentId);
                const a = segment && this.nodes.get(segment.nodeId1);
                const b = segment && this.nodes.get(segment.nodeId2);
                if (a && b) length += Math.hypot(b.x - a.x, b.y - a.y);
            }
            if (length >= maxLength) continue;
            let removedAny = false;
            for (const segmentId of group.segmentIds) {
                if (this.segments.delete(segmentId)) removedAny = true;
            }
            if (removedAny) removedPieces++;
        }
        if (removedPieces) this.onTinyStrayWiresRemoved?.(removedPieces);
        return removedPieces;
    }

    /**
     * Run all cleanup operations
     * @param {{ keep?: Iterable<number> }} [options] - keep: node IDs never pruned as orphans
     */
    cleanup({ keep = [] } = {}) {
        this.releaseStalePins();
        this.mergeCoincidentNodes();
        this.removeZeroLengthSegments();
        this.joinWireEndsToSegments();
        // Before collinear merging, so the bends a stub hung from can straighten
        this.removeTinyStrayWires({ keep });
        this.mergeAllCollinearSegments();
        this.removeOrphanNodes(keep);
    }
    
    /**
     * Clear all nodes and segments
     */
    clear() {
        this.nodes.clear();
        this.segments.clear();
        this._nextNodeId = 1;
    }
    
    // ==================== Utility Methods ====================
    
    /**
     * Check if a segment exists between two nodes
     * @param {number} nodeId1 
     * @param {number} nodeId2 
     * @returns {boolean}
     */
    hasSegment(nodeId1, nodeId2) {
        return this.segments.has(this._makeSegmentId(nodeId1, nodeId2));
    }
    
    /**
     * Get the number of connections at a node (for determining if it's a junction)
     * @param {number} nodeId 
     * @returns {number}
     */
    getConnectionCount(nodeId) {
        return this.getConnectedNodes(nodeId).length;
    }
    
    /**
     * Check if a point lies on a segment (within tolerance)
     * @param {number} x 
     * @param {number} y 
     * @param {string} segmentId 
     * @param {number} tolerance 
     * @returns {boolean}
     */
    isPointOnSegment(x, y, segmentId, tolerance = 0.001) {
        const segment = this.segments.get(segmentId);
        if (!segment) return false;
        
        const node1 = this.nodes.get(segment.nodeId1);
        const node2 = this.nodes.get(segment.nodeId2);
        if (!node1 || !node2) return false;
        
        return this._pointToSegmentDistance(x, y, node1.x, node1.y, node2.x, node2.y) <= tolerance;
    }
    
    /**
     * Serialize the graph to a plain object
     * @returns {{ nodes: Array, segments: Array }}
     */
    toJSON() {
        return {
            nodes: Array.from(this.nodes.values()),
            segments: Array.from(this.segments.values())
        };
    }
    
    /**
     * Load graph from a plain object
     * @param {{ nodes: Array, segments: Array }} data 
     */
    fromJSON(data) {
        this.clear();
        
        let maxId = 0;
        for (const node of data.nodes) {
            this.nodes.set(node.id, { ...node });
            maxId = Math.max(maxId, node.id);
        }
        this._nextNodeId = maxId + 1;
        
        for (const segment of data.segments) {
            this.segments.set(segment.id, { ...segment });
        }
    }
}
