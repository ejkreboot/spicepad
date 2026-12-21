/**
 * StrayWireChecker - Finds wires that connect nothing and helps remove them.
 *
 * Stray wires are floating pieces that touch no component pin, and dead ends:
 * runs of wire from a loose end back to the first pin or junction. They don't
 * change the netlist, but they clutter the schematic and end up in exports.
 *
 * - showStrayWires(): selects them and zooms to them, so Delete removes them
 * - confirmBefore(action): asks before an export or simulation when strays exist
 */

export class StrayWireChecker {
    constructor({ wireGraph, probeManager, selectionManager, viewport, onBeforeSelect, setStatus }) {
        this.wireGraph = wireGraph;
        this.probeManager = probeManager;
        this.selectionManager = selectionManager;
        this.viewport = viewport;
        this.onBeforeSelect = onBeforeSelect;
        this.setStatus = setStatus;
        this.isModalOpen = false;
        // Stray set the user chose to keep; no warning again until it changes
        this._acknowledgedKey = null;
    }

    find() {
        const keep = (this.probeManager?.probes ?? [])
            .map(probe => probe.nodeId)
            .filter(id => id !== null && id !== undefined);
        return this.wireGraph.findStrayWires({ keep });
    }

    /**
     * Describe a result, e.g. "3 stray wires (2 unconnected pieces, 1 dead end)"
     */
    describe(result) {
        const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
        const parts = [];
        if (result.floating.length) parts.push(plural(result.floating.length, 'unconnected piece'));
        if (result.deadEnds.length) parts.push(plural(result.deadEnds.length, 'dead end'));
        return `${plural(result.count, 'stray wire')} (${parts.join(', ')})`;
    }

    /**
     * Select every stray wire and zoom to show them.
     * @returns {object} the findStrayWires result
     */
    showStrayWires() {
        const result = this.find();
        if (result.count === 0) {
            this.setStatus?.('No stray wires found');
            return result;
        }

        this.onBeforeSelect?.();
        const sel = this.selectionManager;
        sel.selectedComponentIds = new Set();
        sel.selectedSegmentIds = new Set(result.segmentIds);
        sel._applySelectionToManagers();

        const bounds = this._segmentBounds(result.segmentIds);
        if (bounds) {
            this.viewport.fitToBounds(bounds, { padding: 80, maxZoom: 1.5, minSize: 200 });
        }
        this.setStatus?.(`Selected ${this.describe(result)}. Press Delete to remove them.`);
        return result;
    }

    /**
     * Ask before an action when stray wires exist.
     * @param {string} action - e.g. 'Export' or 'Run simulation'
     * @returns {Promise<boolean>} true to go ahead with the action
     */
    async confirmBefore(action) {
        const result = this.find();
        if (result.count === 0) return true;
        const key = [...result.segmentIds].sort().join(',');
        if (key === this._acknowledgedKey) return true;

        const choice = await this._ask(result, action);
        if (choice === 'continue') {
            this._acknowledgedKey = key;
            return true;
        }
        if (choice === 'show') {
            this.showStrayWires();
        }
        return false;
    }

    _segmentBounds(segmentIds) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const id of segmentIds) {
            const segment = this.wireGraph.getSegment(id);
            if (!segment) continue;
            for (const nodeId of [segment.nodeId1, segment.nodeId2]) {
                const node = this.wireGraph.getNode(nodeId);
                if (!node) continue;
                minX = Math.min(minX, node.x);
                minY = Math.min(minY, node.y);
                maxX = Math.max(maxX, node.x);
                maxY = Math.max(maxY, node.y);
            }
        }
        return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
    }

    /**
     * @returns {Promise<'show' | 'continue' | 'cancel'>}
     */
    _ask(result, action) {
        const modal = document.getElementById('stray-wire-modal');
        if (!modal) {
            // No dialog on this page: fall back to the browser's own
            return Promise.resolve(
                confirm(`${this.describe(result)} found. ${action} anyway?`) ? 'continue' : 'show'
            );
        }

        const message = modal.querySelector('#stray-wire-message');
        const continueBtn = modal.querySelector('#stray-wire-continue');
        const showBtn = modal.querySelector('#stray-wire-show');
        const closeBtn = modal.querySelector('.modal-close');
        if (message) {
            message.textContent = `This circuit has ${this.describe(result)}: wire that doesn't connect any parts. ` +
                `They don't change the simulation, but they clutter the schematic and are included in exports.`;
        }
        if (continueBtn) continueBtn.textContent = `${action} anyway`;

        modal.classList.add('is-open');
        modal.setAttribute('aria-hidden', 'false');
        this.isModalOpen = true;
        showBtn?.focus();

        return new Promise((resolve) => {
            const finish = (choice) => {
                modal.classList.remove('is-open');
                modal.setAttribute('aria-hidden', 'true');
                this.isModalOpen = false;
                continueBtn?.removeEventListener('click', onContinue);
                showBtn?.removeEventListener('click', onShow);
                closeBtn?.removeEventListener('click', onCancel);
                modal.removeEventListener('click', onBackdrop);
                document.removeEventListener('keydown', onKey, true);
                resolve(choice);
            };
            const onContinue = () => finish('continue');
            const onShow = () => finish('show');
            const onCancel = () => finish('cancel');
            const onBackdrop = (event) => {
                if (event.target === modal) finish('cancel');
            };
            const onKey = (event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    finish('cancel');
                }
            };
            continueBtn?.addEventListener('click', onContinue);
            showBtn?.addEventListener('click', onShow);
            closeBtn?.addEventListener('click', onCancel);
            modal.addEventListener('click', onBackdrop);
            document.addEventListener('keydown', onKey, true);
        });
    }
}
