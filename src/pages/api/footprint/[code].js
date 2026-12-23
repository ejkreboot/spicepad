/**
 * GET /api/footprint/C25804 - The footprint and pin names of a JLCPCB part, read from the
 * drawings EasyEDA publishes. A function because EasyEDA does not let other sites' pages
 * read them. It fetches from that one address only, and answers are cached at the edge.
 */

import { DrawingError, parseDrawings } from '../../../circuit_editor/parts/easyEdaDrawing.js';

export const prerender = false;

const TIMEOUT_MS = 8000;
const MAX_BYTES = 3_000_000;
const DAY = 86400;

function reply(status, body, cacheDays = 0) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': cacheDays ? `public, max-age=${DAY}, s-maxage=${cacheDays * DAY}` : 'no-store'
        }
    });
}

export async function GET({ params, request, url }) {
    const code = params.code || '';
    // A query would get around the cache
    if (!/^C[1-9]\d{0,9}$/.test(code) || url.search) return reply(400, { error: 'Not a JLCPCB part number' });
    if (request.headers.get('sec-fetch-site') === 'cross-site') return reply(403, { error: 'For SpicePad only' });

    let result;
    try {
        const response = await fetch(`https://easyeda.com/api/products/${code}/svgs`, {
            signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/json' }
        });
        if (!response.ok) {
            console.error(`EasyEDA answered ${response.status} for ${code}`);
            return reply(502, { error: `EasyEDA answered ${response.status}` });
        }
        const text = await response.text();
        if (text.length > MAX_BYTES) return reply(422, { error: 'The drawing is too large' }, 1);
        const data = JSON.parse(text);
        if (!data?.success) return reply(404, { error: 'EasyEDA has no drawing of this part' }, 1);
        result = data.result;
    } catch (error) {
        console.error(`EasyEDA lookup failed for ${code}:`, error);
        return reply(502, { error: 'Could not reach EasyEDA' });
    }

    try {
        const footprint = parseDrawings(result);
        return footprint ? reply(200, footprint, 30) : reply(404, { error: 'EasyEDA has no drawing of this part' }, 1);
    } catch (error) {
        if (!(error instanceof DrawingError)) throw error;
        return reply(422, { error: error.message }, 1);
    }
}
