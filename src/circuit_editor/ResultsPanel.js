/**
 * ResultsPanel - Where the Results panel is shown: docked beside the schematic,
 * closed, or in its own window.
 *
 * Popping out moves the live panel element into the new window, so buttons, plots and
 * run status keep working through the references other modules already hold. Plots are
 * redrawn by the destination window's own Plotly (see plotWindow.js).
 */
import { plotlyFor, windowOf } from './plotWindow.js';
import { PLOT_CONFIG } from './ResultsPlotter.js';

const CLOSED_KEY = 'spicepad_results_closed';
const WINDOW_NAME = 'spicepad-results';
const MIN_WIDTH = 280;
const MAX_WIDTH = 800;

export class ResultsPanel {
    /**
     * @param {Object} options
     * @param {(message: string) => void} options.setStatus
     * @param {() => void} options.onBeforeMove - The panel is about to change windows
     * @param {(event: KeyboardEvent) => void} options.onWindowKeyDown - Key pressed in the panel's own window
     */
    constructor({ setStatus, onBeforeMove, onWindowKeyDown }) {
        this.setStatus = setStatus;
        this.onBeforeMove = onBeforeMove;
        this.onWindowKeyDown = onWindowKeyDown;

        this.panel = document.getElementById('results-panel');
        this.handle = document.getElementById('results-resize-handle');
        this.compareModal = document.getElementById('compare-modal');
        this.toolbarActions = document.getElementById('results-toolbar-actions');
        this.popoutBtn = document.getElementById('results-popout-btn');
        this.closeBtn = document.getElementById('results-close-btn');
        this.popup = null;
        this._opening = false;
        /** @type {'docked' | 'closed' | 'window'} */
        this.mode = 'docked';
        if (!this.panel || !this.handle) return;

        this.home = this.panel.parentElement;
        this.closeBtn?.addEventListener('click', () => this.close());
        this.popoutBtn?.addEventListener('click', () => {
            if (this.mode === 'window') this.dock();
            else void this.popOut();
        });
        document.getElementById('results-open-btn')?.addEventListener('click', () => this.reveal({ focus: true }));
        this._setupResize();
        // The window's contents are driven by this page, so it can't outlive it
        window.addEventListener('pagehide', () => this.popup?.close());

        this._setMode(this._readClosed() ? 'closed' : 'docked');
    }

    /** Close the docked panel, giving its space to the schematic */
    close() {
        if (this.mode !== 'docked') return;
        this._setMode('closed');
        this._writeClosed(true);
    }

    /** Make the results visible: reopen a closed panel, or optionally raise its window */
    reveal({ focus = false } = {}) {
        if (this.mode === 'closed') {
            this._setMode('docked');
            this._writeClosed(false);
            this.resizePlots();
        } else if (this.mode === 'window' && focus) {
            this.popup?.focus();
        }
    }

    /** Move the panel into its own window. Needs a user click, or browsers block it. */
    async popOut() {
        if (this.mode === 'window' || this._opening) return;
        const popup = window.open('', WINDOW_NAME, 'popup,width=760,height=820');
        if (!popup) {
            this.setStatus?.('The browser blocked the results window. Allow pop-ups for this site and try again.');
            return;
        }
        this._opening = true;
        this.popup = popup;
        try {
            await this._prepareWindow(popup);
        } catch (error) {
            console.error('Could not open the results window:', error);
            popup.close();
            this.popup = null;
            if (this.mode !== 'window') this.setStatus?.('The results window could not be opened.');
            return;
        } finally {
            this._opening = false;
        }

        this._move(popup.document.body);
        this._setMode('window');
        this._writeClosed(false);
        this.resizePlots();

        // Closing the window (or reloading it, which empties it) puts the panel back
        popup.addEventListener('pagehide', () => this.dock());
        popup.document.addEventListener('keydown', (event) => this.onWindowKeyDown?.(event));
        let timer = null;
        popup.addEventListener('resize', () => {
            clearTimeout(timer);
            timer = setTimeout(() => this.resizePlots(), 50);
        });
    }

    /** Bring the panel back from its own window */
    dock() {
        if (this.mode !== 'window') return;
        const popup = this.popup;
        this.popup = null;
        // Show the panel's place first, so plots are redrawn at their docked size
        this._setMode('docked');
        this._move(this.home);
        popup?.close();
    }

    /** Fit every plot to its current box */
    resizePlots() {
        if (this.mode === 'closed') return;
        for (const area of this._drawnPlots()) {
            plotlyFor(area)?.relayout(area, { width: area.offsetWidth, height: area.offsetHeight });
        }
    }

    // ==================== Internals ====================

    _drawnPlots() {
        return [...this.panel.querySelectorAll('.plot-area')].filter((area) => area._fullLayout);
    }

    _setMode(mode) {
        this.mode = mode;
        const docked = mode === 'docked';
        this.panel.hidden = mode === 'closed';
        this.handle.hidden = !docked;
        if (this.toolbarActions) this.toolbarActions.hidden = docked;
        if (this.closeBtn) this.closeBtn.hidden = !docked;
        if (this.popoutBtn) {
            const label = mode === 'window' ? 'Return results to the editor' : 'Open results in a separate window';
            this.popoutBtn.title = label;
            this.popoutBtn.setAttribute('aria-label', label);
            this.popoutBtn.querySelector('.material-symbols-outlined').textContent =
                mode === 'window' ? 'dock_to_left' : 'open_in_new';
        }
    }

    // Move the panel (and the Compare dialog its button opens) to another document
    _move(parent) {
        this.onBeforeMove?.();
        const plots = this._drawnPlots().map((area) => {
            const figure = {
                area,
                data: area.data,
                layout: JSON.parse(JSON.stringify(area.layout)), // keeps the user's zoom
            };
            plotlyFor(area)?.purge(area);
            return figure;
        });

        parent.appendChild(this.panel);
        if (this.compareModal) windowOf(this.panel).document.body.appendChild(this.compareModal);

        for (const { area, data, layout } of plots) {
            layout.width = area.offsetWidth;
            layout.height = area.offsetHeight;
            plotlyFor(area)?.newPlot(area, data, layout, PLOT_CONFIG);
        }
    }

    // Give the blank window this page's styles and its own copy of Plotly
    async _prepareWindow(popup) {
        const doc = popup.document;
        doc.title = 'Results - SpicePad';
        doc.documentElement.lang = 'en';
        doc.head.replaceChildren();
        doc.body.replaceChildren();
        doc.body.className = 'results-window';
        const title = doc.createElement('title');
        title.textContent = 'Results - SpicePad';
        doc.head.appendChild(title);

        const loaded = (el) => new Promise((resolve) => {
            el.addEventListener('load', () => resolve(true));
            el.addEventListener('error', () => resolve(false));
        });
        const pending = [];
        for (const source of document.querySelectorAll('link[rel="stylesheet"], style')) {
            const copy = doc.importNode(source, true);
            if (source.href) {
                copy.href = source.href; // absolute: a blank window has no address of its own
                pending.push(loaded(copy));
            }
            doc.head.appendChild(copy);
        }
        let plotly = Promise.resolve(true);
        if (window.Plotly) { // without it there are no plots to draw, only tables
            const script = doc.createElement('script');
            // Same build as BaseLayout.astro loads; Astro bundles that tag, so there is none to copy
            script.src = `https://cdn.plot.ly/plotly-${window.Plotly.version}.min.js`;
            plotly = loaded(script);
            doc.head.appendChild(script);
        }

        // A slow web font shouldn't hold the window up; the plots do need Plotly
        const timeout = new Promise((resolve) => setTimeout(resolve, 3000));
        await Promise.race([Promise.all(pending), timeout]);
        const closed = new Promise((resolve) => popup.addEventListener('pagehide', () => resolve(false)));
        if (!(await Promise.race([plotly, closed]))) throw new Error('Plotly did not load in the results window.');
        if (popup.closed) throw new Error('The results window was closed.');
    }

    _setupResize() {
        let startX = 0;
        let startWidth = 0;
        let resizing = false;
        let timer = null;

        this.handle.addEventListener('mousedown', (e) => {
            resizing = true;
            startX = e.clientX;
            startWidth = this.panel.offsetWidth;
            this.handle.classList.add('resizing');
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            e.preventDefault();
        });
        document.addEventListener('mousemove', (e) => {
            if (!resizing) return;
            const width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidth + startX - e.clientX));
            this.panel.style.width = `${width}px`;
            clearTimeout(timer);
            timer = setTimeout(() => this.resizePlots(), 50);
        });
        document.addEventListener('mouseup', () => {
            if (!resizing) return;
            resizing = false;
            this.handle.classList.remove('resizing');
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            clearTimeout(timer);
            this.resizePlots();
        });
    }

    _readClosed() {
        try {
            return localStorage.getItem(CLOSED_KEY) === '1';
        } catch (_) {
            return false;
        }
    }

    _writeClosed(closed) {
        try {
            if (closed) localStorage.setItem(CLOSED_KEY, '1');
            else localStorage.removeItem(CLOSED_KEY);
        } catch (_) { /* storage unavailable: the panel just reopens next time */ }
    }
}
