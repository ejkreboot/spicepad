/**
 * SubcircuitTable - Stores each distinct subcircuit definition once in a saved
 * circuit instead of once per placed instance.
 *
 * Saved form: a top-level `subcircuits` map of key -> .subckt text. Parts point at it
 * with meta.definition.subcircuit.definitionRef (and meta.customSubcircuitDefinitionRef
 * for an instance override). The table is rebuilt from the parts on every save, so a
 * definition stays as long as one part uses it and goes when the last one is deleted.
 */

import { resolveSubcircuitOverride } from './SubcircuitManager.js';

const normalize = text => text.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Serialized components with their subcircuit text moved into a shared table.
 * Never mutates the components passed in (their meta is the live part's meta).
 * @param {Object[]} components - serialized components ({ ..., meta })
 * @returns {{ components: Object[], subcircuits: Object<string, string> | null }}
 */
export function compactSubcircuits(components = []) {
    const subcircuits = {};
    const keyByText = new Map();
    const usedKeys = new Set();

    const refFor = (name, text) => {
        const normalized = normalize(text);
        if (keyByText.has(normalized)) return keyByText.get(normalized);
        const base = (name || 'SUB').trim() || 'SUB';
        let key = base;
        for (let n = 2; usedKeys.has(key.toLowerCase()); n += 1) key = `${base}~${n}`;
        usedKeys.add(key.toLowerCase());
        keyByText.set(normalized, key);
        subcircuits[key] = text;
        return key;
    };

    const out = components.map(comp => {
        const meta = comp?.meta;
        const sub = meta?.definition?.subcircuit;
        const text = typeof sub?.definition === 'string' ? sub.definition : '';
        if (!text.trim()) return comp;

        const { definition: _text, ...subRest } = sub;
        const newMeta = {
            ...meta,
            definition: { ...meta.definition, subcircuit: { ...subRest, definitionRef: refFor(sub.name, text) } }
        };

        // Overrides that are only the old editor's flattened copy of the base are dropped
        if (typeof meta.customSubcircuitDefinition === 'string') {
            const override = resolveSubcircuitOverride(text, meta.customSubcircuitDefinition);
            newMeta.customSubcircuitDefinition = null;
            if (override && normalize(override) !== normalize(text)) {
                newMeta.customSubcircuitDefinitionRef = refFor(sub.name, override);
            }
        }
        return { ...comp, meta: newMeta };
    });

    return { components: out, subcircuits: Object.keys(subcircuits).length ? subcircuits : null };
}

/**
 * Inverse of compactSubcircuits: put the table's text back on each part.
 * Circuits saved before the table existed come back unchanged.
 * @param {Object} data - a serialized circuit
 * @returns {Object} a circuit whose parts carry their own definition text
 */
export function expandSubcircuits(data) {
    const table = data?.subcircuits;
    if (!table || typeof table !== 'object' || !Array.isArray(data.components)) return data;

    const lookup = (key, what) => {
        if (Object.prototype.hasOwnProperty.call(table, key)) return table[key];
        console.warn(`Saved circuit is missing subcircuit ${what} "${key}"`);
        return '';
    };

    const components = data.components.map(comp => {
        const meta = comp?.meta;
        const sub = meta?.definition?.subcircuit;
        const hasBaseRef = typeof sub?.definitionRef === 'string';
        const hasOverrideRef = typeof meta?.customSubcircuitDefinitionRef === 'string';
        if (!hasBaseRef && !hasOverrideRef) return comp;

        const newMeta = { ...meta };
        if (hasBaseRef) {
            const { definitionRef, ...subRest } = sub;
            newMeta.definition = { ...meta.definition, subcircuit: { ...subRest, definition: lookup(definitionRef, 'definition') } };
        }
        if (hasOverrideRef) {
            delete newMeta.customSubcircuitDefinitionRef;
            newMeta.customSubcircuitDefinition = lookup(meta.customSubcircuitDefinitionRef, 'override') || null;
        }
        return { ...comp, meta: newMeta };
    });

    const { subcircuits: _table, ...rest } = data;
    return { ...rest, components };
}
