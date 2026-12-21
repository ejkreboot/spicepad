/**
 * ComponentEditorModal - Handles the component editor modal and probe editor modal.
 *
 * Manages double-click-to-edit flow for components (label, value, model,
 * custom SPICE, subcircuit args/body), net flags (net name), probes
 * (label, type, color) and text labels (content, font size).
 */

import { resolveSubcircuitOverride } from './SubcircuitManager.js';

// Net names become SPICE node names, so keep them to plain identifiers
const NET_NAME_PATTERN = /^[A-Za-z0-9_]+$/;

export class ComponentEditorModal {
    constructor({ canvas, componentManager, probeManager, textManager, subcircuitManager, onSave, onEditStart, onEditEnd, canEditTextOnDoubleClick }) {
        this.canvas = canvas;
        this.componentManager = componentManager;
        this.probeManager = probeManager;
        this.textManager = textManager;
        this.subcircuitManager = subcircuitManager;
        this.onSave = onSave;
        // Bracket a change for undo: onEditStart before it, onEditEnd(description) after
        this.onEditStart = onEditStart;
        this.onEditEnd = onEditEnd;
        this._editingText = null;
        // The text tool edits text in place on click, so it opts out of the dialog
        this.canEditTextOnDoubleClick = canEditTextOnDoubleClick || (() => true);

        this._modalOpen = false;
        this._editingComponent = null;
        this._editingProbe = null;
        this._onComponentSaved = null;
    }

    get isModalOpen() {
        return this._modalOpen;
    }

    setupComponentEditor() {
        const overlay = document.getElementById('component-modal');
        const closeBtn = document.querySelector('#component-modal .modal-close');
        const cancelBtn = document.getElementById('component-cancel-btn');
        const saveBtn = document.getElementById('component-save-btn');

        if (overlay) {
            overlay.addEventListener('click', (event) => {
                if (event.target === overlay) {
                    this.closeComponentModal();
                }
            });
        }

        closeBtn?.addEventListener('click', () => this.closeComponentModal());
        cancelBtn?.addEventListener('click', () => this.closeComponentModal());
        saveBtn?.addEventListener('click', () => this.saveComponentModal());

        // Net flags only have a name, so Enter in that field confirms the dialog
        document.getElementById('component-label-input')?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && this._isNetFlag(this._editingComponent)) {
                event.preventDefault();
                this.saveComponentModal();
            }
        });

        const probeOverlay = document.getElementById('probe-modal');
        const probeCloseBtn = document.querySelector('#probe-modal .modal-close');
        const probeCancelBtn = document.getElementById('probe-modal-cancel');
        const probeSaveBtn = document.getElementById('probe-modal-save');

        if (probeOverlay) {
            probeOverlay.addEventListener('click', (event) => {
                if (event.target === probeOverlay) {
                    this.closeProbeModal();
                }
            });
        }

        probeCloseBtn?.addEventListener('click', () => this.closeProbeModal());
        probeCancelBtn?.addEventListener('click', () => this.closeProbeModal());
        probeSaveBtn?.addEventListener('click', () => this.saveProbeModal());

        const textOverlay = document.getElementById('text-modal');
        if (textOverlay) {
            textOverlay.addEventListener('click', (event) => {
                if (event.target === textOverlay) {
                    this.closeTextModal();
                }
            });
        }
        document.querySelector('#text-modal .modal-close')?.addEventListener('click', () => this.closeTextModal());
        document.getElementById('text-modal-cancel')?.addEventListener('click', () => this.closeTextModal());
        document.getElementById('text-modal-save')?.addEventListener('click', () => this.saveTextModal());
        for (const id of ['text-content-input', 'text-size-input']) {
            document.getElementById(id)?.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    this.saveTextModal();
                }
            });
        }

        this.canvas.addEventListener('dblclick', (event) => {
            if (this._modalOpen) return;
            const rect = this.canvas.getBoundingClientRect();
            const screenX = event.clientX - rect.left;
            const screenY = event.clientY - rect.top;
            // We need the viewport reference for screenToWorld — use componentManager's viewport
            const world = this.componentManager.viewport.screenToWorld(screenX, screenY);

            const probe = this.probeManager.getProbeAt(world.x, world.y);
            if (probe) {
                event.preventDefault();
                this.openProbeModal(probe);
                return;
            }

            const text = this.canEditTextOnDoubleClick() ? this.textManager?.getTextAt(world.x, world.y) : null;
            if (text) {
                event.preventDefault();
                this.openTextModal(text);
                return;
            }

            const hit = this.componentManager.getComponentAt(world.x, world.y);
            if (!hit) return;
            event.preventDefault();
            this.openComponentModal(hit);
        });
    }

    openProbeModal(probe) {
        const modal = document.getElementById('probe-modal');
        const input = document.getElementById('probe-label-input');
        const typeSelect = document.getElementById('probe-type-select');
        const colorInput = document.getElementById('probe-color-input');
        if (!modal || !input || !typeSelect || !colorInput) return;

        this._editingProbe = probe;
        input.value = probe.label;
        typeSelect.value = probe.type || 'voltage';
        colorInput.value = probe.color || '#3b82f6';

        modal.classList.add('is-open');
        modal.setAttribute('aria-hidden', 'false');
        this._modalOpen = true;

        setTimeout(() => {
            input.focus();
            input.select();
        }, 100);

        const handleEnter = (e) => {
            if (e.key === 'Enter') {
                this.saveProbeModal();
                input.removeEventListener('keydown', handleEnter);
            }
        };
        input.addEventListener('keydown', handleEnter);
    }

    closeProbeModal() {
        const modal = document.getElementById('probe-modal');
        if (modal) {
            modal.classList.remove('is-open');
            modal.setAttribute('aria-hidden', 'true');
        }
        this._modalOpen = false;
        this._editingProbe = null;
    }

    saveProbeModal() {
        const input = document.getElementById('probe-label-input');
        const typeSelect = document.getElementById('probe-type-select');
        const colorInput = document.getElementById('probe-color-input');
        if (!input || !typeSelect || !colorInput || !this._editingProbe) {
            this.closeProbeModal();
            return;
        }

        const newLabel = input.value.trim();
        if (newLabel === '') {
            alert('Probe name cannot be empty.');
            return;
        }

        if (!this.probeManager.isProbeLabelUnique(newLabel, this._editingProbe.id)) {
            alert(`The name "${newLabel}" is already in use. Please choose a unique name.`);
            return;
        }

        const newType = typeSelect.value;
        const newColor = colorInput.value;

        this.probeManager.updateProbeLabel(this._editingProbe.id, newLabel);
        this.probeManager.updateProbeType(this._editingProbe.id, newType);
        this.probeManager.updateProbeColor(this._editingProbe.id, newColor);
        this.onSave?.();
        this.closeProbeModal();
    }

    openTextModal(text) {
        const modal = document.getElementById('text-modal');
        const contentInput = document.getElementById('text-content-input');
        const sizeInput = document.getElementById('text-size-input');
        if (!modal || !contentInput || !sizeInput) return;

        this._editingText = text;
        contentInput.value = text.content;
        sizeInput.value = String(text.fontSize);

        modal.classList.add('is-open');
        modal.setAttribute('aria-hidden', 'false');
        this._modalOpen = true;

        setTimeout(() => {
            contentInput.focus();
            contentInput.select();
        }, 100);
    }

    closeTextModal() {
        const modal = document.getElementById('text-modal');
        if (modal) {
            modal.classList.remove('is-open');
            modal.setAttribute('aria-hidden', 'true');
        }
        this._modalOpen = false;
        this._editingText = null;
    }

    saveTextModal() {
        const contentInput = document.getElementById('text-content-input');
        const sizeInput = document.getElementById('text-size-input');
        const text = this._editingText;
        if (!contentInput || !sizeInput || !text || !this.textManager?.getText(text.id)) {
            this.closeTextModal();
            return;
        }

        const content = contentInput.value;
        if (content.trim() === '') {
            alert('Text cannot be empty. Delete the text instead.');
            return;
        }

        const fontSize = Number(sizeInput.value);
        const min = Number(sizeInput.min) || 1;
        const max = Number(sizeInput.max) || 200;
        if (!Number.isFinite(fontSize) || fontSize < min || fontSize > max) {
            alert(`Font size must be between ${min} and ${max}.`);
            return;
        }

        this.onEditStart?.();
        this.textManager.updateTextContent(text.id, content);
        this.textManager.updateTextFontSize(text.id, fontSize);
        this.onEditEnd?.('Edit text');
        this.onSave?.();
        this.closeTextModal();
    }

    _normalizeDefinitionModels(definition) {
        const list = Array.isArray(definition?.models) ? definition.models : [];
        return list
            .map((entry, index) => {
                const modelText = typeof entry?.model === 'string' ? entry.model.trim() : '';
                if (!modelText) return null;
                const name = (typeof entry?.name === 'string' && entry.name.trim())
                    ? entry.name.trim()
                    : this._extractModelName(modelText) || `Model ${index + 1}`;
                return { name, model: modelText };
            })
            .filter(Boolean);
    }

    _extractModelName(statement = '') {
        if (typeof statement !== 'string') return '';
        const match = statement.match(/\.model\s+([^\s]+)/i);
        return match ? match[1] : '';
    }

    _isNetFlag(component) {
        return Boolean(component?.meta?.isNetFlag || component?.meta?.definition?.isNetFlag);
    }

    /**
     * @param {import('./Component.js').Component} component
     * @param {{ onSaved?: () => void }} [options] - onSaved runs after a successful save
     */
    openComponentModal(component, { onSaved } = {}) {
        const overlay = document.getElementById('component-modal');
        const labelInput = document.getElementById('component-label-input');
        const modelField = document.getElementById('component-model-field');
        const modelSelect = document.getElementById('component-model-select');
        const valueField = document.getElementById('component-value-field');
        const valueInput = document.getElementById('component-value-input');
        const subcktArgsField = document.getElementById('component-subcircuit-args-field');
        const subcktArgsContainer = document.getElementById('component-subcircuit-args-container');
        const subcktBodyField = document.getElementById('component-subcircuit-body-field');
        const subcktBodyInput = document.getElementById('component-subcircuit-body');
        const customModelInput = document.getElementById('component-custom-model-input');
        const customModelField = customModelInput?.closest('.modal-field');

        if (!overlay || !labelInput || !modelField || !modelSelect || !valueField || !valueInput || !customModelInput || !subcktArgsField || !subcktArgsContainer) return;

        const definition = component.meta?.definition;
        const isSubcircuit = definition?.componentType === 'subcircuit';
        const models = this._normalizeDefinitionModels(definition);
        const defaultValue = definition?.defaultValue;
        const hasValue =
            component.meta?.valueText !== null &&
            component.meta?.valueText !== undefined ||
            (defaultValue !== null && defaultValue !== undefined);

        labelInput.value = component.meta?.designatorText ?? component.name ?? component.id ?? '';

        const isNetFlag = this._isNetFlag(component);
        const titleEl = document.getElementById('component-modal-title');
        const labelLabel = overlay.querySelector('label[for="component-label-input"]');
        if (titleEl) titleEl.textContent = isNetFlag ? 'Net Flag' : 'Edit Component';
        if (labelLabel) labelLabel.textContent = isNetFlag ? 'Net Name' : 'Label';

        if (isSubcircuit) {
            modelField.style.display = 'none';
            modelSelect.innerHTML = '';
            if (customModelField) customModelField.style.display = 'none';
        } else if (models.length > 0) {
            modelField.style.display = 'flex';
            modelSelect.innerHTML = '';
            models.forEach(entry => {
                const option = document.createElement('option');
                option.value = entry.name;
                option.textContent = entry.name;
                modelSelect.appendChild(option);
            });
            const preferred = component.meta?.selectedModelName;
            const fallback = models[0]?.name;
            if (preferred && models.some(m => m.name === preferred)) {
                modelSelect.value = preferred;
            } else if (fallback) {
                modelSelect.value = fallback;
            }
        } else {
            modelField.style.display = 'none';
            modelSelect.innerHTML = '';
            if (customModelField) customModelField.style.display = 'flex';
        }

        if (!isSubcircuit && customModelField) {
            customModelField.style.display = 'flex';
        }

        const customModel = component.meta?.customModelStatement?.trim() ||
            (typeof component.meta?.spiceModel === 'string' && component.meta.spiceModel.trim().toLowerCase().startsWith('.model')
                ? component.meta.spiceModel.trim()
                : '');
        customModelInput.value = customModel;

        if (!isSubcircuit && hasValue) {
            valueField.style.display = 'flex';
            valueInput.disabled = false;
            valueInput.value = component.meta?.valueText ?? defaultValue ?? '';
        } else {
            valueField.style.display = 'none';
            valueInput.disabled = true;
            valueInput.value = '';
        }

        if (isSubcircuit) {
            const parsed = this.subcircuitManager.parseSubcircuitHeader(definition?.subcircuit?.definition || '');
            const args = parsed.params;
            const existingArgs = component.meta?.subcircuitArgs || {};
            subcktArgsContainer.innerHTML = '';
            if (args.length > 0) {
                args.forEach(arg => {
                    const row = document.createElement('div');
                    row.className = 'modal-field subckt-arg-row';

                    const label = document.createElement('label');
                    label.textContent = arg.name;
                    label.htmlFor = `subckt-arg-${arg.name}`;

                    const input = document.createElement('input');
                    input.type = 'text';
                    input.id = `subckt-arg-${arg.name}`;
                    input.dataset.argName = arg.name;
                    input.value = existingArgs[arg.name] ?? '';
                    if (arg.defaultValue) {
                        input.placeholder = arg.defaultValue;
                    }

                    row.appendChild(label);
                    row.appendChild(input);
                    subcktArgsContainer.appendChild(row);
                });
                subcktArgsField.style.display = 'flex';
            } else {
                subcktArgsField.style.display = 'none';
                subcktArgsContainer.innerHTML = '';
            }
        } else {
            subcktArgsField.style.display = 'none';
            subcktArgsContainer.innerHTML = '';
        }

        if (isSubcircuit && subcktBodyField && subcktBodyInput) {
            const baseDefinition = definition?.subcircuit?.definition || '';
            const overrideDefinition = resolveSubcircuitOverride(baseDefinition, component.meta?.customSubcircuitDefinition);
            const effectiveDefinition = overrideDefinition || baseDefinition;
            const split = this.subcircuitManager.splitSubcircuitDefinition(effectiveDefinition, definition?.subcircuit?.name || 'SUBCKT');
            subcktBodyField.style.display = 'flex';
            subcktBodyInput.value = split.bodyLines.join('\n');
        } else if (subcktBodyField && subcktBodyInput) {
            subcktBodyField.style.display = 'none';
            subcktBodyInput.value = '';
        }

        if (isNetFlag) {
            // Only the name matters for a flag; hide every SPICE-element field
            [modelField, valueField, customModelField, subcktArgsField, subcktBodyField]
                .forEach(field => { if (field) field.style.display = 'none'; });
        }

        overlay.classList.add('is-open');
        overlay.setAttribute('aria-hidden', 'false');
        this._modalOpen = true;
        this._editingComponent = component;
        this._onComponentSaved = onSaved ?? null;
        labelInput.focus();
        labelInput.select();
    }

    closeComponentModal() {
        const overlay = document.getElementById('component-modal');
        if (overlay) {
            overlay.classList.remove('is-open');
            overlay.setAttribute('aria-hidden', 'true');
        }
        this._modalOpen = false;
        this._editingComponent = null;
        this._onComponentSaved = null;
    }

    saveComponentModal() {
        if (!this._editingComponent) {
            this.closeComponentModal();
            return;
        }

        if (this._isNetFlag(this._editingComponent)) {
            this._saveNetFlag();
            return;
        }

        const labelInput = document.getElementById('component-label-input');
        const modelField = document.getElementById('component-model-field');
        const modelSelect = document.getElementById('component-model-select');
        const valueField = document.getElementById('component-value-field');
        const valueInput = document.getElementById('component-value-input');
        const subcktArgsContainer = document.getElementById('component-subcircuit-args-container');
        const subcktBodyInput = document.getElementById('component-subcircuit-body');
        const customModelInput = document.getElementById('component-custom-model-input');

        if (!labelInput || !modelField || !modelSelect || !valueField || !valueInput || !customModelInput) {
            this.closeComponentModal();
            return;
        }

        const label = labelInput.value.trim();
        const value = valueInput.value.trim();
        const customModel = customModelInput.value.trim();
        const isSubcircuit = this._editingComponent.meta?.definition?.componentType === 'subcircuit';

        // ngspice rejects the whole netlist if two elements share a name (case-insensitive)
        const clash = label && this.componentManager.components.find(c =>
            c !== this._editingComponent
            && !this._isNetFlag(c)
            && (c.meta?.designatorText || '').toUpperCase() === label.toUpperCase()
        );
        if (clash) {
            alert(`Another component is already named ${clash.meta.designatorText}. Designators must be unique.`);
            return;
        }

        const models =this._normalizeDefinitionModels(this._editingComponent.meta?.definition);
        if (models.length > 0 && modelField.style.display !== 'none') {
            const selectedName = modelSelect.value || models[0]?.name || null;
            this._editingComponent.meta.selectedModelName = selectedName || null;
        } else {
            this._editingComponent.meta.selectedModelName = null;
        }

        this._editingComponent.meta.designatorText = label;
        if (!isSubcircuit && valueField.style.display !== 'none') {
            this._editingComponent.meta.valueText = value;
        } else if (isSubcircuit) {
            this._editingComponent.meta.valueText = null;
        }
        const customModelStatement = customModel.toLowerCase().startsWith('.model') ? customModel : '';

        this._editingComponent.meta.customModelStatement = customModelStatement || null;
        this._editingComponent.meta.spiceModel = null;

        if (subcktArgsContainer && isSubcircuit) {
            const entries = Array.from(subcktArgsContainer.querySelectorAll('input[data-arg-name]'));
            const argMap = {};
            entries.forEach(input => {
                const name = input.dataset.argName;
                const val = input.value.trim();
                if (name && val) {
                    argMap[name] = val;
                }
            });
            this._editingComponent.meta.subcircuitArgs = Object.keys(argMap).length > 0 ? argMap : null;
        } else {
            this._editingComponent.meta.subcircuitArgs = null;
        }

        if (isSubcircuit && subcktBodyInput) {
            const baseDefinition = this._editingComponent.meta?.definition?.subcircuit?.definition || '';
            const parsed = this.subcircuitManager.parseSubcircuitHeader(baseDefinition);
            const split = this.subcircuitManager.splitSubcircuitDefinition(baseDefinition, parsed.name || this._editingComponent.meta?.definition?.subcircuit?.name || 'SUB');
            const sanitizedBody = subcktBodyInput.value
                .split(/\r?\n/)
                .map(line => line.replace(/\s+$/u, ''))
                .filter(Boolean);
            // Drop the outer .subckt/.ends pair if the whole block was pasted in;
            // inner helper blocks are part of the body and must be kept
            const count = re => sanitizedBody.filter(line => re.test(line.trim())).length;
            if (/^\.subckt\b/i.test(sanitizedBody[0]?.trim() || '')
                && /^\.ends\b/i.test(sanitizedBody[sanitizedBody.length - 1]?.trim() || '')
                && count(/^\.subckt\b/i) === count(/^\.ends\b/i)) {
                sanitizedBody.shift();
                sanitizedBody.pop();
            }
            const unchanged = sanitizedBody.join('\n') === split.bodyLines.join('\n');

            if (sanitizedBody.length > 0 && !unchanged) {
                const rebuilt = [
                    ...split.prefix,
                    split.header,
                    ...sanitizedBody,
                    split.ends,
                    ...split.suffix
                ].filter(Boolean).join('\n');
                this._editingComponent.meta.customSubcircuitDefinition = rebuilt;
            } else {
                this._editingComponent.meta.customSubcircuitDefinition = null;
            }
        } else {
            this._editingComponent.meta.customSubcircuitDefinition = null;
        }

        this.componentManager.viewport.render();
        this._onComponentSaved?.();
        this.closeComponentModal();
    }

    _saveNetFlag() {
        const labelInput = document.getElementById('component-label-input');
        const name = labelInput?.value.trim() ?? '';
        if (!NET_NAME_PATTERN.test(name)) {
            alert('Net names may only contain letters, digits and underscores (e.g. VCC, VSS, V_5V).');
            return;
        }

        this._editingComponent.meta.designatorText = name;
        this.componentManager.viewport.render();
        this._onComponentSaved?.();
        this.closeComponentModal();
    }
}
