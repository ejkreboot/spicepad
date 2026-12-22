/**
 * partsSource - Finds JLCPCB parts through jlcsearch (jlcsearch.tscircuit.com), a free
 * public index of JLCPCB's catalog that browsers can call without a key.
 *
 * Only a value, package or search text is sent. Results are never trusted to match the
 * query (the index reads "10k" as 10 Ω, for one): each is checked against the spec.
 */

import { CHIP_PACKAGES, equivalentFor, polarityFits } from './partMatching.js';

const BASE_URL = 'https://jlcsearch.tscircuit.com/';
const TIMEOUT_MS = 20000;
const LIBRARY_RANK = { basic: 0, preferred: 1, extended: 2 };
/** Fewer than this in stock and another part is suggested first */
const LOW_STOCK = 500;
const MAX_CANDIDATES = 8;

export const DEFAULT_PREFS = { package: '0603', minVoltage: 25 };

const cache = new Map();

/** GET a list from the index. Answers are kept for the session; failures are not. */
function fetchList(path, params) {
    const url = `${BASE_URL}${path}?${new URLSearchParams(params)}`;
    if (!cache.has(url)) {
        const request = (async () => {
            const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), credentials: 'omit' });
            const data = await response.json().catch(() => null);
            if (!response.ok) throw new Error(data?.message || `Parts search failed (HTTP ${response.status})`);
            const list = data && Object.values(data).find(Array.isArray);
            if (!list) throw new Error('Parts search returned something unexpected');
            return list;
        })();
        cache.set(url, request);
        request.catch(() => cache.delete(url));
    }
    return cache.get(url);
}

function toCandidate(raw) {
    return {
        lcsc: `C${raw.lcsc}`,
        mpn: String(raw.mfr || ''),
        package: String(raw.package || ''),
        description: String(raw.description || ''),
        library: raw.is_basic ? 'basic' : raw.is_preferred ? 'preferred' : 'extended',
        // null: the index has no recent figure, which is not the same as none in stock
        stock: Number.isFinite(raw.stock) ? raw.stock : null,
        // Small-quantity price. Value searches only give the bulk price (price1), so no price there.
        price: Number.isFinite(raw.price) ? raw.price : null
    };
}

/** Free-text search: a part number, an LCSC number (C25804) or keywords. */
export async function searchParts(query) {
    const list = await fetchList('api/search', { q: query.trim(), limit: '20' });
    return list.map(toCandidate);
}

function rank(entries) {
    const score = ({ raw }) => [
        raw.stock !== null && raw.stock !== undefined && raw.stock < LOW_STOCK ? 1 : 0,
        LIBRARY_RANK[raw.is_basic ? 'basic' : raw.is_preferred ? 'preferred' : 'extended'],
        raw.price ?? raw.price1 ?? Infinity
    ];
    return entries
        .map(entry => ({ entry, s: score(entry) }))
        .sort((a, b) => a.s[0] - b.s[0] || a.s[1] - b.s[1] || (a.s[2] === b.s[2] ? 0 : a.s[2] - b.s[2]))
        .map(({ entry }) => entry);
}

function unique(list) {
    return [...new Map(list.map(raw => [raw.lcsc, raw])).values()];
}

const sameValue = (a, b) => Number.isFinite(a) && Math.abs(a - b) <= Math.abs(b) * 1e-3;

function passiveFits(spec, raw, prefs) {
    if (!CHIP_PACKAGES.includes(raw.package) || !raw.is_surface_mount) return false;
    if (spec.kind === 'resistor') {
        return sameValue(raw.resistance, spec.value) && !raw.is_potentiometer && !raw.is_multi_resistor_chip
            && raw.tolerance_fraction !== null && raw.tolerance_fraction <= 0.01;
    }
    return sameValue(raw.capacitance_farads, spec.value) && !raw.is_polarized && raw.capacitor_type === 'ceramic'
        && raw.voltage_rating >= prefs.minVoltage && /^(C0G|NP0|X[5678][RST])/i.test(raw.temperature_coefficient || '');
}

async function findPassives(spec, prefs) {
    const [path, field] = spec.kind === 'resistor'
        ? ['resistors/list.json', 'resistance'] : ['capacitors/list.json', 'capacitance'];
    const query = async (extra) => {
        // Lists stop at 100 entries, so Basic and Preferred parts are asked for by name
        const lists = await Promise.all([{ is_basic: 'true' }, { is_preferred: 'true' }, {}]
            .map(tier => fetchList(path, { [field]: String(spec.value), ...extra, ...tier })));
        return unique(lists.flat()).filter(raw => passiveFits(spec, raw, prefs));
    };
    const exact = await query({ package: prefs.package });
    if (exact.length) return rank(exact.map(raw => ({ raw })));
    const others = await query({});
    return rank(others.map(raw => ({ raw, note: `No match in ${prefs.package}; this is ${raw.package}` })));
}

async function findEquivalents(spec) {
    const known = equivalentFor(spec);
    if (!known) return [];
    const lists = await Promise.all(known.find.map(q => fetchList('api/search', { q, limit: '20' })));
    return rank(unique(lists.flat())
        .filter(raw => known.mpn.test(raw.mfr || '') && polarityFits(spec, raw.description))
        .map(raw => ({ raw, note: known.note })));
}

/** Whether suggestParts can look for this spec; anything else has to be searched by hand. */
export function canSuggest(spec) {
    if (spec.kind === 'resistor' || spec.kind === 'capacitor') return spec.value > 0;
    return Boolean(equivalentFor(spec));
}

/**
 * Parts matching a spec, best first: in stock, then Basic, Preferred, Extended, then price.
 * Parts whose footprint is known come before any whose footprint is not.
 * @param {Object} spec - From partSpec()
 * @param {{ package: string, minVoltage: number }} [prefs]
 * @param {{ hasFootprint?: (candidate: Object) => boolean }} [options]
 * @returns {Promise<Array<Object>>} candidates, each perhaps with a `note` on how it differs
 */
export async function suggestParts(spec, prefs = DEFAULT_PREFS, { hasFootprint = () => true } = {}) {
    if (!canSuggest(spec)) return [];
    const passive = spec.kind === 'resistor' || spec.kind === 'capacitor';
    const found = await (passive ? findPassives(spec, prefs) : findEquivalents(spec));
    const all = found.map(({ raw, note }) => ({ ...toCandidate(raw), ...(note ? { note } : {}) }));
    const candidates = [...all.filter(hasFootprint), ...all.filter(c => !hasFootprint(c))].slice(0, MAX_CANDIDATES);
    if (passive && candidates.length) {
        // The value search lacks the small-quantity price; a failed lookup just leaves it out
        const [detail] = await searchParts(candidates[0].lcsc).catch(() => []);
        if (detail?.lcsc === candidates[0].lcsc) {
            candidates[0].price = detail.price;
            candidates[0].stock = detail.stock ?? candidates[0].stock;
        }
    }
    return candidates;
}

/** The part searched for most sensibly when nothing can be suggested. */
export function defaultQuery(spec) {
    if (spec.kind === 'led') {
        const colour = spec.label.match(/red|green|blue|white|yellow|orange/i)?.[0].toLowerCase();
        return `${colour ? `${colour} ` : ''}LED 0603`;
    }
    if (spec.kind === 'polarized') return `${spec.label} tantalum`;
    return spec.label === '?' ? '' : spec.label;
}
