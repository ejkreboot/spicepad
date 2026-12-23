/**
 * PartsPanel - The Parts window: pick a real JLCPCB part for each group of identical
 * components, and export the bill of materials.
 *
 * Nothing is sent anywhere until the user presses Find matches or Search. Suggestions
 * are only shown; a part is assigned when the user presses Use (or Use all suggestions).
 * That also looks up its footprint for the EasyEDA export.
 */

import { buildBomCsv, CHIP_PACKAGES, footprintForPart, formatEngineering, groupParts } from './partMatching.js';
import { moveToUnit, planChips, spareUnits } from './chips.js';
import { easyEdaFootprint, FootprintLookup, isDrawing, pinLabels, unusedPins } from './partFootprints.js';
import { canSuggest, defaultQuery, DEFAULT_PREFS, searchParts, suggestParts } from './partsSource.js';
import { downloadBlob } from '../SchematicExporter.js';

const PREFS_KEY = 'spicepad_parts_prefs';
const VOLTAGES = [10, 16, 25, 50, 100];
const LIBRARY_LABELS = { basic: 'Basic', preferred: 'Preferred', extended: 'Extended' };
const UNITS = { resistor: 'Ω', capacitor: 'F', polarized: 'F' };

/** Create an element; strings (often from the parts index) only ever become text. */
function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(child => child !== null && child !== undefined));
    return node;
}

function loadPrefs() {
    try {
        const saved = JSON.parse(localStorage.getItem(PREFS_KEY)) || {};
        return {
            package: CHIP_PACKAGES.includes(saved.package) ? saved.package : DEFAULT_PREFS.package,
            minVoltage: VOLTAGES.includes(saved.minVoltage) ? saved.minVoltage : DEFAULT_PREFS.minVoltage
        };
    } catch {
        return { ...DEFAULT_PREFS };
    }
}

export class PartsPanel {
    /**
     * @param {Object} options
     * @param {() => Object[]} options.getComponents
     * @param {() => Object} options.getWires - As WireGraph.toJSON() gives them
     * @param {() => void} options.beginEdit - Bracket a change as one undo step
     * @param {(description: string) => void} options.endEdit
     * @param {(message: string) => void} options.setStatus
     * @param {() => boolean} options.isLocked - True while Claude is editing the circuit
     */
    constructor({ getComponents, getWires, beginEdit, endEdit, setStatus, isLocked }) {
        Object.assign(this, { getComponents, getWires, beginEdit, endEdit, setStatus, isLocked });
        this.isModalOpen = false;
        this.prefs = loadPrefs();
        this.suggestions = new Map(); // spec key -> { state: 'loading' | 'done' | 'error', list, error }
        this.chooser = null;          // { id, query, state, list, error } for the row being chosen by hand
        this.footprints = new FootprintLookup(getComponents, () => this.render());
        this._run = 0;                // changes when suggestions are dropped, so late answers are ignored
    }

    setup() {
        this.modal = document.getElementById('parts-modal');
        this.body = document.getElementById('parts-list');
        if (!this.modal || !this.body) return;
        const byId = (id) => document.getElementById(id);
        this.message = byId('parts-message');
        this.findBtn = byId('parts-find-btn');
        this.useAllBtn = byId('parts-use-all-btn');

        const packageSelect = byId('parts-package');
        packageSelect.replaceChildren(...CHIP_PACKAGES.map(p => el('option', { value: p, textContent: p })));
        packageSelect.value = this.prefs.package;
        const voltageSelect = byId('parts-voltage');
        voltageSelect.replaceChildren(...VOLTAGES.map(v => el('option', { value: String(v), textContent: `${v} V` })));
        voltageSelect.value = String(this.prefs.minVoltage);
        const onPrefs = () => {
            this.prefs = { package: packageSelect.value, minVoltage: Number(voltageSelect.value) };
            localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs));
            // Suggestions already shown were for the old choices: look again
            const hadSuggestions = this.suggestions.size > 0;
            this._dropSuggestions();
            if (hadSuggestions) void this.findMatches();
            else this.render();
        };
        packageSelect.addEventListener('change', onPrefs);
        voltageSelect.addEventListener('change', onPrefs);

        byId('parts-btn')?.addEventListener('click', () => this.open());
        this.modal.querySelector('.modal-close')?.addEventListener('click', () => this.close());
        this.modal.addEventListener('click', (event) => {
            if (event.target === this.modal) this.close();
        });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && this.isModalOpen) this.close();
        });
        this.findBtn.addEventListener('click', () => void this.findMatches());
        this.useAllBtn.addEventListener('click', () => this._useAll());
        byId('parts-bom-btn').addEventListener('click', () => void this.exportBom());
        byId('export-bom-btn')?.addEventListener('click', () => void this.exportBom());
    }

    open() {
        this.chooser = null;
        this.modal.classList.add('is-open');
        this.modal.setAttribute('aria-hidden', 'false');
        this.isModalOpen = true;
        this.render();
        this.findBtn.focus();
    }

    close() {
        this.modal.classList.remove('is-open');
        this.modal.setAttribute('aria-hidden', 'true');
        this.isModalOpen = false;
    }

    _dropSuggestions() {
        this._run += 1;
        this.suggestions.clear();
    }

    // ==================== Finding and assigning ====================

    /** Look up every group that has no part yet and that can be matched automatically. */
    async findMatches() {
        const run = this._run;
        const wanted = groupParts(this.getComponents()).groups.filter(g =>
            !g.part && canSuggest(g.spec) && !['done', 'loading'].includes(this.suggestions.get(g.spec.key)?.state));
        for (const { spec } of wanted) this.suggestions.set(spec.key, { state: 'loading' });
        this.render();

        // A few at a time: this is someone's free service
        const queue = [...wanted];
        const worker = async () => {
            for (let group = queue.shift(); group; group = queue.shift()) {
                if (run !== this._run) return;
                let result;
                try {
                    const list = await suggestParts(group.spec, this.prefs, {
                        hasFootprint: part => Boolean(footprintForPart(group.components[0], part))
                    });
                    result = { state: 'done', list };
                } catch (error) {
                    result = { state: 'error', error: this._describeError(error) };
                }
                if (run !== this._run) return;
                this.suggestions.set(group.spec.key, result);
                this.render();
            }
        };
        await Promise.all([worker(), worker(), worker()]);
    }

    _describeError(error) {
        if (error?.name === 'TimeoutError') return 'The parts search took too long';
        if (error instanceof TypeError) return 'Could not reach the parts search';
        return error?.message || 'The parts search failed';
    }

    /** Assign a part to every component in the groups, as one undo step. */
    _assign(pairs, description) {
        if (this.isLocked()) {
            this.setStatus('Wait for Claude to finish editing the circuit');
            return;
        }
        this.beginEdit();
        for (const { group, part } of pairs) {
            for (const comp of group.components) {
                if (part) {
                    const { lcsc, mpn, package: pkg, description: text, library } = part;
                    comp.meta.part = { lcsc, mpn, package: pkg, description: text, library, forKey: group.spec.key };
                } else {
                    delete comp.meta.part;
                }
            }
        }
        this.endEdit(description);
        this.chooser = null;
        this.render();
        if (pairs.some(({ part }) => part)) void this.footprints.ensure();
    }

    _planChips() {
        return planChips({ components: this.getComponents(), wires: this.getWires() });
    }

    /** Put a symbol in a unit of a chip, trading places with the one there */
    _moveToUnit(comp, chip, unit) {
        if (this.isLocked()) {
            this.setStatus('Wait for Claude to finish editing the circuit');
            return;
        }
        this.beginEdit();
        for (const [member, slot] of moveToUnit(this.plan, comp, chip, unit)) member.meta.part.slot = slot;
        this.endEdit('Pair symbols in a chip');
        this.render();
    }

    /** Save which pads the pins of a part go to, as chosen by hand */
    _choosePads(group, pads) {
        if (this.isLocked()) {
            this.setStatus('Wait for Claude to finish editing the circuit');
            return;
        }
        this.beginEdit();
        for (const comp of group.components) comp.meta.part.pads = { ...pads };
        this.endEdit('Choose pads');
        this.render();
    }

    _pendingSuggestions() {
        return groupParts(this.getComponents()).groups
            .filter(g => !g.part && this.suggestions.get(g.spec.key)?.list?.length)
            .map(group => ({ group, part: this.suggestions.get(group.spec.key).list[0] }));
    }

    _useAll() {
        const pairs = this._pendingSuggestions();
        if (pairs.length) this._assign(pairs, 'Assign parts');
    }

    async _search(query) {
        const chooser = this.chooser;
        if (!chooser || !query.trim()) return;
        Object.assign(chooser, { query, state: 'loading', list: null, error: null });
        this.render();
        let result;
        try {
            result = { state: 'done', list: await searchParts(query) };
        } catch (error) {
            result = { state: 'error', error: this._describeError(error) };
        }
        // Another row was opened, or another search started, meanwhile
        if (this.chooser !== chooser || chooser.query !== query) return;
        Object.assign(chooser, result);
        this.render();
    }

    // ==================== BOM ====================

    async exportBom() {
        const components = this.getComponents();
        const { groups } = groupParts(components);
        if (!groups.length) {
            this._report('Nothing to list: the schematic has no parts to buy');
            return;
        }
        const blob = new Blob([buildBomCsv(components, this._planChips().seats)], { type: 'text/csv' });
        let name = 'circuit-bom.csv';
        if (window.showSaveFilePicker) {
            try {
                const handle = await window.showSaveFilePicker({
                    suggestedName: name,
                    types: [{ description: 'Bill of materials (CSV)', accept: { 'text/csv': ['.csv'] } }]
                });
                const writable = await handle.createWritable();
                await writable.write(blob);
                await writable.close();
                name = handle.name;
            } catch (error) {
                if (error.name === 'AbortError') return;
                downloadBlob(blob, name);
            }
        } else {
            downloadBlob(blob, name);
        }
        const missing = groups.filter(g => !g.part).flatMap(g => g.designators);
        this._report(`Exported ${name}${missing.length ? `. No JLCPCB part chosen for ${missing.join(', ')}` : ''}`);
    }

    _report(text) {
        this.setStatus(text);
        if (this.isModalOpen) this.message.textContent = text;
    }

    // ==================== Rendering ====================

    render() {
        if (!this.isModalOpen) return;
        const { groups, sources } = groupParts(this.getComponents());
        this.plan = this._planChips();
        const assigned = groups.filter(g => g.part).length;
        const notes = [];
        if (groups.length) notes.push(`${assigned} of ${groups.length} parts chosen.`);
        if (sources.length) notes.push(`Left out as simulation sources: ${sources.join(', ')}.`);
        this.message.textContent = notes.join(' ');

        // Rebuilding the rows would lose what is being typed in the search box
        const typing = this.body.querySelector('.parts-search input');
        const hadFocus = typing && document.activeElement === typing;
        if (typing && this.chooser && this.chooser.state !== 'loading') this.chooser.draft = typing.value;

        this.body.replaceChildren(...(groups.length
            ? groups.map(group => this._renderGroup(group))
            : [el('p', { className: 'parts-empty', textContent: 'Add resistors, capacitors, diodes or transistors to the schematic to choose parts for them.' })]));
        if (hadFocus) this.body.querySelector('.parts-search input')?.focus();

        const loading = [...this.suggestions.values()].some(s => s.state === 'loading');
        const findable = groups.some(g => !g.part && canSuggest(g.spec) && this.suggestions.get(g.spec.key)?.state !== 'done');
        this.findBtn.disabled = loading || !findable;
        this.findBtn.textContent = loading ? 'Finding…' : 'Find matches';
        const pending = this._pendingSuggestions().length;
        this.useAllBtn.disabled = loading || pending === 0;
        this.useAllBtn.textContent = pending ? `Use all suggestions (${pending})` : 'Use all suggestions';
    }

    _renderGroup(group) {
        const { spec, part, designators } = group;
        const suggestion = part ? null : this.suggestions.get(spec.key);
        const top = suggestion?.list?.[0];
        const choosing = this.chooser?.id === group.id;

        // Shown as the simulator reads it, so "1M" (1 mΩ in SPICE) is caught here
        const reading = spec.value && UNITS[spec.kind] ? `= ${formatEngineering(spec.value)}${UNITS[spec.kind]}` : '';
        const heading = el('div', { className: 'parts-what' },
            el('strong', { textContent: designators.join(', ') }),
            el('span', { textContent: spec.label }),
            reading ? el('small', { textContent: reading }) : null);

        let choice;
        if (part) {
            choice = this._renderPart(group, part);
        } else if (top) {
            choice = this._renderPart(group, top, true);
        } else {
            const text = suggestion?.state === 'loading' ? 'Searching…'
                : suggestion?.state === 'error' ? suggestion.error
                    : suggestion ? 'No match found. Try Choose.'
                        : canSuggest(spec) ? 'No part chosen'
                            : spec.kind === 'resistor' || spec.kind === 'capacitor'
                                ? 'Value not understood. Choose a part by hand.'
                                : 'Choose a part by hand';
            choice = el('div', { className: `parts-choice parts-none${suggestion?.state === 'error' ? ' parts-problem' : ''}`, textContent: text });
        }
        if (group.stale) {
            choice.append(el('small', { className: 'parts-problem', textContent: 'The value changed since a part was chosen, so that part no longer counts.' }));
        }

        const button = (textContent, onclick, primary = false) =>
            el('button', { type: 'button', className: `btn btn-small ${primary ? 'btn-primary' : 'btn-secondary'}`, textContent, onclick });
        const actions = el('div', { className: 'parts-actions' },
            top ? button('Use', () => this._assign([{ group, part: top }], 'Assign part'), true) : null,
            button(choosing ? 'Cancel' : part ? 'Change' : 'Choose', () => {
                this.chooser = choosing ? null : { id: group.id, query: defaultQuery(spec), state: 'idle' };
                this.render();
                this.body.querySelector('.parts-search input')?.select();
            }),
            part ? button('Clear', () => this._assign([{ group, part: null }], 'Clear part')) : null);

        const row = el('div', { className: 'parts-row' }, heading, choice, actions);
        return el('div', { className: 'parts-group' }, row, choosing ? this._renderChooser(group, this.suggestions.get(spec.key)) : null);
    }

    _renderPart(group, part, suggested = false) {
        const link = el('a', {
            href: `https://jlcpcb.com/partdetail/${encodeURIComponent(part.lcsc)}`,
            target: '_blank', rel: 'noopener noreferrer', textContent: part.lcsc
        });
        const library = LIBRARY_LABELS[part.library] ? part.library : 'extended';
        const facts = [];
        if ('stock' in part) facts.push(part.stock === null ? 'stock unknown' : `${part.stock.toLocaleString('en-US')} in stock`);
        if (part.price) facts.push(`$${part.price}`);
        return el('div', { className: `parts-choice${suggested ? ' parts-suggested' : ''}` },
            el('div', { className: 'parts-title' },
                link, el('span', { textContent: part.mpn }), el('span', { textContent: part.package }),
                el('span', { className: `parts-tier parts-tier-${library}`, textContent: LIBRARY_LABELS[library] }),
                facts.length ? el('span', { className: 'parts-facts', textContent: facts.join(' · ') }) : null),
            part.description ? el('small', { textContent: part.description }) : null,
            part.note ? el('small', { className: 'parts-note', textContent: part.note }) : null,
            group.part === part ? this._renderFootprint(group, part) : null);
    }

    /** Whether the chosen part has a footprint for EasyEDA, and which pads its pins go to */
    _renderFootprint(group, part) {
        const comp = group.components[0];
        const found = easyEdaFootprint(comp);
        const failure = this.footprints.failed.get(part.lcsc);
        const note = (textContent, className = 'parts-note') => el('small', { className, textContent });
        if (this.footprints.running.has(part.lcsc)) return note('Looking up the footprint…', '');

        if (!isDrawing(part.drawing)) {
            const line = found ? note(`Footprint: ${found.land.title}, drawn by SpicePad`, '')
                : note(failure ? `No footprint: ${failure.message}. It will be left off the PCB.` : 'Footprint not looked up yet');
            if (!failure?.final) {
                line.append(' ', el('button', {
                    type: 'button', className: 'btn btn-small btn-secondary', textContent: failure ? 'Try again' : 'Look up',
                    onclick: () => void this.footprints.ensure()
                }));
            }
            return line;
        }

        const { title, pins, pads } = part.drawing;
        const box = el('div', { className: 'parts-footprint' }, note(`Footprint: ${title}`, ''));
        if (found?.units) {
            box.append(...this._renderChips(group));
            return box;
        }
        if (found?.drawing) {
            const unused = unusedPins(part, found.pads);
            if (unused.length) box.append(note(`Nothing connects to ${unused.join(', ')}`));
            if (!part.pads) return box;
        } else {
            box.append(note(found ? `Pins not certain, so SpicePad's own ${found.land.title} is used unless you choose:`
                : 'Which pad does each pin go to? Check the datasheet.'));
        }

        // Pads chosen by hand stay open to change
        const names = new Map(pins.map(p => [p.num, p.name]));
        const nums = [...new Set(pads.map(p => p.num))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
        const chosen = { ...part.pads };
        const row = el('div', { className: 'parts-pads' });
        const labels = pinLabels(comp);
        comp.pins.forEach((pin, i) => {
            const select = el('select', { ariaLabel: `Pad for ${labels[i]}` }, el('option', { value: '', textContent: '–' }),
                ...nums.map(num => el('option', {
                    value: num, textContent: names.get(num) && names.get(num) !== num ? `${num} ${names.get(num)}` : num
                })));
            select.value = chosen[pin.id] ?? '';
            select.addEventListener('change', () => {
                // A pad takes one pin
                for (const key of Object.keys(chosen)) if (chosen[key] === select.value) delete chosen[key];
                if (select.value) chosen[pin.id] = select.value;
                else delete chosen[pin.id];
                this._choosePads(group, chosen);
            });
            row.append(el('label', {}, labels[i], select));
        });
        box.append(row);
        return box;
    }

    /** Which symbols share each chip, as lists to swap them with */
    _renderChips(group) {
        const members = new Set(group.components);
        const chips = this.plan.chips.filter(chip => chip.units.some(comp => members.has(comp)));
        const name = (comp) => String(comp.meta.designatorText || comp.name);
        const note = (textContent, className = 'parts-note') => el('small', { className, textContent });
        const size = chips[0].units.length;
        const lines = [note(`${chips.length} chip${chips.length === 1 ? '' : 's'}, each holding ${size} of these:`, '')];
        for (const chip of chips) {
            // Only symbols on the same supplies can go in this chip
            const options = this.plan.chips.filter(c => c.family === chip.family && c.supplies === chip.supplies)
                .flatMap(c => c.units).filter(Boolean);
            lines.push(el('div', { className: 'parts-pads' }, el('strong', { textContent: chip.name }),
                ...chip.units.map((comp, unit) => {
                    const select = el('select', { ariaLabel: `Symbol for section ${unit + 1} of ${chip.name}` },
                        comp ? null : el('option', { value: '', textContent: 'unused' }),
                        ...options.map(c => el('option', { value: c.id, textContent: name(c) })));
                    select.value = comp?.id ?? '';
                    select.addEventListener('change', () => {
                        this._moveToUnit(options.find(c => c.id === select.value), chip, unit);
                    });
                    return select;
                })));
        }
        if (new Set(chips.map(c => c.supplies)).size > 1) {
            lines.push(note('Symbols on different supply nets cannot share a chip.', ''));
        }
        for (const { chip, pads } of spareUnits({ chips })) {
            lines.push(note(`${chip} has an unused section (pads ${pads.join(', ')}). Connect its inputs so they do not float.`));
        }
        return lines;
    }

    _renderChooser(group, suggestion) {
        const chooser = this.chooser;
        const input = el('input', {
            type: 'text', value: chooser.draft ?? chooser.query, placeholder: 'Part number, LCSC number (C25804) or keywords',
            ariaLabel: `Search parts for ${group.designators.join(', ')}`
        });
        const form = el('form', { className: 'parts-search' }, input,
            el('button', { type: 'submit', className: 'btn btn-secondary btn-small', textContent: 'Search' }));
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            chooser.draft = undefined;
            void this._search(input.value);
        });

        const list = chooser.list ?? (chooser.state === 'idle' ? suggestion?.list : null);
        const results = el('div', { className: 'parts-results' });
        if (chooser.state === 'loading') results.append(el('p', { textContent: 'Searching…' }));
        else if (chooser.state === 'error') results.append(el('p', { className: 'parts-problem', textContent: chooser.error }));
        else if (chooser.list && !chooser.list.length) results.append(el('p', { textContent: 'Nothing found' }));
        for (const part of list ?? []) {
            results.append(el('div', { className: 'parts-result' }, this._renderPart(group, part),
                el('button', {
                    type: 'button', className: 'btn btn-primary btn-small', textContent: 'Use',
                    onclick: () => this._assign([{ group, part }], 'Assign part')
                })));
        }
        return el('div', { className: 'parts-chooser' }, form, results);
    }
}
