/**
 * The conversation with Claude: calls the Messages API straight from the browser
 * with the user's own key, streams replies, and runs the tool loop.
 *
 * The history is append-only (thinking blocks must be passed back unchanged), and
 * every assistant message is stored exactly as the API returned it.
 */
import { TOOL_DEFINITIONS } from './chatTools.js';
import { modelInfo } from './chatStore.js';

const MAX_TOKENS = 32000;
const MAX_STEPS_PER_TURN = 60; // API calls in one turn before we stop and ask the user
const MAX_STREAM_RETRIES = 2;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export const SYSTEM_PROMPT = `You are Claude, built into SpicePad, a browser-based SPICE circuit editor and simulator (ngspice). You help the user design, build, change, simulate and understand circuits by calling tools that act on the schematic open in their editor. The user watches the schematic update as you work.

How the editor works:
- Coordinates are world units; x grows to the right, y grows downward; the grid is 10. Typical two-pin parts span 40–60 units. Leave at least 40–60 units between parts so wires and labels stay readable, and lay circuits out left-to-right (inputs left, outputs right) with ground at the bottom.
- Parts have designators (R1, C2, V1, Q1). Pins are "<designator>.<pin>", e.g. "R1.1" or "Q1.B". Call list_part_types to learn type ids and pin ids before placing a part type you have not used yet in this conversation.
- Place parts with anchor + at (put a chosen pin on a grid point): it makes wiring predictable. Rotation is 0/90/180/270, clockwise. add_part returns each pin's world position; wire to the pins, not to guessed points.
- Wires run between pins and/or points with right-angle corners. Ending a wire on the middle of another wire makes a junction. A wire that merely passes over a pin does not connect to it; read the warnings tool results return.
- Ground and net labels are parts (kinds "ground" and "net flag"). A net flag's designator is the net name; flags with the same name are connected. Every circuit needs ground (net 0). Name the nets you care about (e.g. in, out) with net flags so signals are easy to read: v(out).
- SPICE value suffixes: f p n u m k meg g t. "M" and "m" both mean milli; use "meg" for 1e6.
- Simulation directives are ngspice control commands, one per line, no leading dot: "tran 10u 10m", "ac dec 50 1 1meg", "dc V1 0 5 0.1", "op". Measurements work too: "meas ac f3db WHEN vdb(out)=-3". Sources need an analysis-appropriate value, e.g. "AC 1" for ac analysis, "SIN(0 1 1k)" or "PULSE(0 5 0 1n 1n 0.5m 1m)" for transient.
- set_simulation changes what the user's Run button runs. run_simulation runs privately and returns statistics; show_plot then shows the waveform in the chat. run_in_editor plots probed signals in the user's Results panel. show_schematic shows a picture of the schematic in the chat; use it to check the layout after larger edits.

How to work:
- Before changing an existing circuit, call get_circuit. Change only what the request needs; do not move, rename or re-value the user's parts unless asked.
- After building or rewiring, call get_connectivity and fix unconnected pins and warnings before saying you are done. When the request is about behavior (a cutoff, gain, timing, a bias point), simulate and check the numbers rather than assuming.
- Never discard the user's work (new_circuit, deleting most parts) unless they asked for a new or replacement circuit; if that is unclear, ask first.
- Each of your turns is a single undo step for the user, and they can revert a whole turn from the chat, so make the requested edits directly without asking permission for each one.
- If a tool fails, read its error, adjust, and retry a different way; after a few failed attempts at the same thing, explain the problem to the user instead of looping.
- Be concise. Lead with what you built or changed and the key numbers (e.g. "−3 dB at 1.02 kHz"), then anything the user should check. Use short paragraphs or lists; no tables.
- User messages may begin with a bracketed [App note: …] written by SpicePad, not the user (for example that the circuit changed outside the chat). Take it into account.`;

export class ClaudeAgent {
    constructor() {
        /** @type {Array<object>} Messages API history, append-only */
        this.history = [];
        this._client = null;
        this._clientKey = null;
        this._sdk = null;
    }

    async sdk() {
        this._sdk ??= (await import('@anthropic-ai/sdk')).default;
        return this._sdk;
    }

    async client(apiKey) {
        const Anthropic = await this.sdk();
        if (!this._client || this._clientKey !== apiKey) {
            this._client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
            this._clientKey = apiKey;
        }
        return this._client;
    }

    /** A free request that fails with AuthenticationError for a bad key. */
    async verifyKey(apiKey) {
        const client = await this.client(apiKey);
        await client.models.list({ limit: 1 });
    }

    /**
     * Run one turn: append the user's content (if any) and loop until Claude stops
     * calling tools.
     * @param {object} opts
     * @param {string|Array|null} opts.userContent - null continues an interrupted turn
     * @param {string} opts.apiKey
     * @param {{ model: string, effort: string }} opts.settings
     * @param {AbortSignal} opts.signal
     * @param {(event: object) => void} opts.onEvent - stream and progress events for the UI
     * @param {(toolUse: object) => Promise<{content, isError}>} opts.runTool
     * @returns {Promise<{ stop: string, details?: object }>}
     */
    async runTurn({ userContent, apiKey, settings, signal, onEvent, runTool }) {
        const Anthropic = await this.sdk();
        const client = await this.client(apiKey);
        if (userContent != null) this.history.push({ role: 'user', content: userContent });
        const model = modelInfo(settings.model);

        for (let step = 0; step < MAX_STEPS_PER_TURN; step++) {
            const params = {
                model: model.id,
                max_tokens: MAX_TOKENS,
                system: SYSTEM_PROMPT,
                tools: TOOL_DEFINITIONS,
                messages: this.history,
                thinking: { type: 'adaptive', display: 'summarized' },
                output_config: { effort: settings.effort },
                cache_control: { type: 'ephemeral' },
            };
            if (model.fallbacks) {
                params.betas = [FALLBACK_BETA];
                params.fallbacks = 'default';
            }

            const message = await this._streamOnce(client, Anthropic, params, signal, onEvent);
            onEvent({ type: 'message_done', message });
            this.history.push({ role: 'assistant', content: message.content });

            if (message.stop_reason === 'refusal') {
                return { stop: 'refusal', details: message.stop_details ?? null };
            }

            const toolUses = message.content.filter((b) => b.type === 'tool_use');
            if (toolUses.length === 0) {
                if (message.stop_reason === 'pause_turn') continue;
                return { stop: message.stop_reason };
            }

            // Every tool_use needs a tool_result, even when we do not run it
            const results = [];
            for (const toolUse of toolUses) {
                if (signal.aborted) {
                    results.push(errorResult(toolUse, 'Not run: the user pressed Stop.'));
                } else if (message.stop_reason === 'max_tokens') {
                    results.push(errorResult(toolUse, 'Not run: your reply hit the output limit, so this input may be cut off. Send it again, shorter if possible.'));
                } else {
                    const out = await runTool(toolUse);
                    results.push({ type: 'tool_result', tool_use_id: toolUse.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
                }
            }
            this.history.push({ role: 'user', content: results });
            if (signal.aborted) return { stop: 'aborted' };
        }
        return { stop: 'step_limit' };
    }

    async _streamOnce(client, Anthropic, params, signal, onEvent) {
        for (let attempt = 0; ; attempt++) {
            onEvent({ type: 'request_start' });
            try {
                const stream = client.beta.messages.stream(params, { signal });
                for await (const event of stream) onEvent({ type: 'stream', event });
                return await stream.finalMessage();
            } catch (error) {
                // API errors and aborts go to the caller; only malformed streamed tool
                // input (a JSON parse failure) or a dropped connection is retried here.
                if (signal.aborted || error instanceof Anthropic.APIError || attempt >= MAX_STREAM_RETRIES) throw error;
                console.warn('Retrying a Claude request after a stream error:', error);
                onEvent({ type: 'retry' });
            }
        }
    }

    /** Usage of the last response, which approximates the context size. */
    static contextTokens(usage) {
        if (!usage) return 0;
        return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
    }
}

function errorResult(toolUse, text) {
    return { type: 'tool_result', tool_use_id: toolUse.id, content: text, is_error: true };
}

/** A user-facing explanation of a failed request, using the SDK's typed errors. */
export function describeApiError(Anthropic, error) {
    if (!Anthropic || !(error instanceof Anthropic.APIError)) {
        return { text: `Something went wrong: ${error?.message || error}`, retry: true };
    }
    const apiMessage = error.error?.error?.message || error.message;
    if (error instanceof Anthropic.APIConnectionError) {
        return { text: 'Could not reach api.anthropic.com. Check your connection; an ad blocker or network policy can also block it.', retry: true };
    }
    if (error instanceof Anthropic.AuthenticationError) {
        return { text: 'Anthropic rejected the API key. Enter a valid key to continue.', retry: true, badKey: true };
    }
    if (error instanceof Anthropic.PermissionDeniedError) {
        return { text: `This API key is not allowed to make this request: ${apiMessage}`, retry: false };
    }
    if (error instanceof Anthropic.NotFoundError) {
        return { text: `The selected model is not available to this API key (${apiMessage}). Pick another model in Settings.`, retry: true, openSettings: true };
    }
    if (error instanceof Anthropic.RateLimitError) {
        return { text: 'Anthropic is rate-limiting this API key. Wait a moment, then retry.', retry: true };
    }
    if (error instanceof Anthropic.BadRequestError) {
        return { text: `Anthropic rejected the request: ${apiMessage}`, retry: true };
    }
    if (error instanceof Anthropic.InternalServerError || (error.status ?? 0) >= 500) {
        return { text: 'Anthropic’s API is busy or had an error. Retry in a moment.', retry: true };
    }
    return { text: `Request failed (${error.status ?? 'error'}): ${apiMessage}`, retry: true };
}
