/**
 * The Claude chat pane on the circuit editor page.
 *
 * Safety model, in the order a user meets it:
 * - Bring-your-own-key: the key is asked for once, checked with a free request,
 *   and stored only in this browser (see chatStore.js).
 * - While Claude works the schematic is locked (an overlay and no editor shortcuts),
 *   so its edits and the user's never interleave. Stop is always one click away.
 * - Each Claude turn is one undo step (⌘Z), and each turn that changed anything gets
 *   a summary with a Revert button in the chat.
 * - If the user edits or reverts between turns, the next message tells Claude so it
 *   re-reads the circuit instead of acting on a stale picture.
 */
import { ClaudeAgent, describeApiError } from './ClaudeAgent.js';
import { executeTool, describeAttempt, EDITING_TOOLS } from './chatTools.js';
import { renderMarkdown } from './markdown.js';
import {
    MODELS, EFFORTS, modelInfo,
    loadApiKey, saveApiKey, forgetApiKey, isKeyRemembered, maskKey,
    loadSettings, saveSettings,
    loadConversation, saveConversation, clearConversation,
} from './chatStore.js';
import { UNDO_TYPES } from '../UndoManager.js';

const CONVERSATION_VERSION = 1;
const LONG_CONTEXT_TOKENS = 150000;
const MIN_WIDTH = 300;
const MAX_WIDTH = 720;
const KEY_CONSOLE_URL = 'https://platform.claude.com/settings/keys';
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const UNDO_KEY = IS_MAC ? '⌘Z' : 'Ctrl+Z';

const SUGGESTIONS = [
    'Build an RC low-pass filter with a 1 kHz cutoff and show its Bode plot',
    'Explain what the circuit in the editor does',
    'Simulate this circuit and tell me if anything looks wrong',
    'Add a 5 V supply and an LED with a current-limiting resistor',
];

const $ = (id) => document.getElementById(id);
const clone = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
const sameState = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const icon = (name, cls = '') => {
    const span = document.createElement('span');
    span.className = `material-symbols-outlined ${cls}`.trim();
    span.textContent = name;
    span.setAttribute('aria-hidden', 'true');
    return span;
};
const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
};
const fmtTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n));

export function installChatPane(app, api) {
    const pane = new ChatPane(app, api);
    pane.init();
    app.chatPane = pane;
    return pane;
}

class ChatPane {
    constructor(app, api) {
        this.app = app;
        this.api = api;
        this.agent = new ClaudeAgent();
        this.settings = loadSettings();
        this.apiKey = loadApiKey();

        this.items = [];          // transcript shown in the pane (persisted)
        this.turns = {};          // turnId -> { before, after, summary, reverted }
        this.turnCounter = 0;
        this.usage = { cost: 0, context: 0 };
        this.lastSeenState = null; // circuit JSON when Claude last finished a turn
        this.pendingRevertNote = false;
        this.toolState = { lastRun: null };

        this.busy = false;
        this.abortController = null;
        this.live = null;          // per-request streaming state
        this.nodes = new Map();    // transcript item -> its DOM node
        this.view = 'chat';        // chat | key | settings
    }

    // ================================================================ setup

    init() {
        this.pane = $('chat-pane');
        if (!this.pane) return;
        this.log = $('chat-log');
        this.input = $('chat-input');
        this.sendBtn = $('chat-send-btn');
        this.stopBtn = $('chat-stop-btn');
        this.meta = $('chat-meta');
        this.toggleBtn = $('chat-toggle-btn');
        const hint = this.pane.querySelector('.chat-hint');
        if (hint) hint.textContent = `${UNDO_KEY} undoes a whole reply`;
        if (!IS_MAC) {
            for (const node of [this.toggleBtn, $('chat-close-btn')]) node?.setAttribute('title', node.title.replace('⌘. / ', ''));
        }

        this._buildEditorLock();
        this._bindEvents();
        this._applyWidth();
        this.setOpen(this.settings.open, { focus: false });
        this._showView(this.apiKey ? 'chat' : 'key');
        this._renderAll();
        this._updateMeta();

        loadConversation().then((saved) => {
            if (saved?.version !== CONVERSATION_VERSION || this.items.length) return;
            this.agent.history = saved.history ?? [];
            this.items = saved.items ?? [];
            this.turns = saved.turns ?? {};
            this.turnCounter = saved.turnCounter ?? 0;
            this.usage = saved.usage ?? this.usage;
            this.lastSeenState = saved.lastSeenState ?? null;
            this.pendingRevertNote = Boolean(saved.pendingRevertNote);
            // A turn cut short by closing the page leaves no live request to resume
            this.items = this.items.map((item) => (item.status === 'running' || item.status === 'pending'
                ? { ...item, status: 'error', label: `${item.label.replace(/…$/, '')} (interrupted)` }
                : item));
            this._renderAll();
            this._updateMeta();
        });
    }

    _bindEvents() {
        this.toggleBtn?.addEventListener('click', () => this.setOpen(!this.isOpen()));
        $('chat-close-btn')?.addEventListener('click', () => this.setOpen(false));
        $('chat-new-btn')?.addEventListener('click', () => this.newChat());
        $('chat-settings-btn')?.addEventListener('click', () => this._showView(this.view === 'settings' ? 'chat' : 'settings'));

        $('chat-form')?.addEventListener('submit', (event) => {
            event.preventDefault();
            this.send(this.input.value);
        });
        this.input?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                event.preventDefault();
                this.send(this.input.value);
            } else if (event.key === 'Escape' && this.busy) {
                event.preventDefault();
                this.stop();
            }
        });
        this.input?.addEventListener('input', () => this._autoGrow());
        this.stopBtn?.addEventListener('click', () => this.stop());

        // Key form
        $('chat-onboarding')?.addEventListener('submit', (event) => {
            event.preventDefault();
            this._connectKey();
        });
        $('chat-key-cancel')?.addEventListener('click', () => this._showView('chat'));
        const consoleLink = $('chat-key-console-link');
        if (consoleLink) consoleLink.href = KEY_CONSOLE_URL;

        // Settings
        const effortSelect = $('chat-effort-select');
        // The model can be picked in Settings or, with short names, under the message box
        this.modelSelects = [$('chat-model-select'), $('chat-model-quick')].filter(Boolean);
        for (const select of this.modelSelects) {
            const quick = select.id === 'chat-model-quick';
            select.replaceChildren(...MODELS.map((m) => {
                const option = new Option(quick ? m.label.replace(/^Claude /, '') : `${m.label} — ${m.note}`, m.id);
                option.title = m.note;
                return option;
            }));
            select.value = this.settings.model;
            select.addEventListener('change', () => this._updateSettings({ model: select.value }));
        }
        if (effortSelect) {
            effortSelect.innerHTML = '';
            for (const e of EFFORTS) effortSelect.append(new Option(e.label, e.id));
            effortSelect.value = this.settings.effort;
            effortSelect.addEventListener('change', () => this._updateSettings({ effort: effortSelect.value }));
        }
        $('chat-change-key-btn')?.addEventListener('click', () => this._showView('key'));
        $('chat-forget-key-btn')?.addEventListener('click', () => {
            if (!window.confirm('Remove the saved API key from this browser?')) return;
            forgetApiKey();
            this.apiKey = null;
            this._showView('key');
        });
        $('chat-settings-done')?.addEventListener('click', () => this._showView('chat'));

        // Toggle shortcut: ⌘. / Ctrl+.
        document.addEventListener('keydown', (event) => {
            if (event.key === '.' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
                event.preventDefault();
                this.setOpen(!this.isOpen());
            }
        });

        window.addEventListener('beforeunload', (event) => {
            if (this.busy) {
                event.preventDefault();
                event.returnValue = '';
            }
        });

        this._bindResize();
    }

    _bindResize() {
        const handle = $('chat-resize-handle');
        if (!handle) return;
        let startX = 0;
        let startWidth = 0;
        const move = (event) => {
            this.settings.width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidth + (startX - event.clientX)));
            this._applyWidth();
        };
        const up = () => {
            document.removeEventListener('mousemove', move);
            document.removeEventListener('mouseup', up);
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            handle.classList.remove('resizing');
            saveSettings(this.settings);
        };
        handle.addEventListener('mousedown', (event) => {
            startX = event.clientX;
            startWidth = this.pane.offsetWidth;
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            handle.classList.add('resizing');
            document.addEventListener('mousemove', move);
            document.addEventListener('mouseup', up);
            event.preventDefault();
        });
    }

    _applyWidth() {
        this.pane.style.setProperty('--chat-width', `${this.settings.width}px`);
    }

    _updateSettings(patch) {
        Object.assign(this.settings, patch);
        saveSettings(this.settings);
        for (const select of this.modelSelects ?? []) select.value = this.settings.model;
        this._updateMeta();
    }

    // ================================================================ open / views

    isOpen() {
        return !this.pane.hidden;
    }

    setOpen(open, { focus = true } = {}) {
        this.pane.hidden = !open;
        this.toggleBtn?.classList.toggle('active', open);
        this.toggleBtn?.setAttribute('aria-expanded', String(open));
        if (this.settings.open !== open) this._updateSettings({ open });
        if (open && focus) {
            requestAnimationFrame(() => (this.view === 'key' ? $('chat-key-input') : this.input)?.focus());
        }
    }

    _showView(view) {
        if (view === 'chat' && !this.apiKey) view = 'key';
        this.view = view;
        $('chat-onboarding').hidden = view !== 'key';
        $('chat-settings').hidden = view !== 'settings';
        $('chat-main').hidden = view !== 'chat';
        $('chat-settings-btn')?.classList.toggle('active', view === 'settings');
        if (view === 'key') {
            const input = $('chat-key-input');
            input.value = '';
            $('chat-key-error').hidden = true;
            $('chat-key-remember').checked = this.apiKey ? isKeyRemembered() : true;
            $('chat-key-cancel').hidden = !this.apiKey;
            if (this.isOpen()) requestAnimationFrame(() => input.focus());
        }
        if (view === 'settings') {
            $('chat-effort-select').value = this.settings.effort;
            $('chat-key-status').textContent = this.apiKey
                ? `${maskKey(this.apiKey)} — ${isKeyRemembered() ? 'remembered on this device' : 'kept for this tab only'}`
                : 'No key';
        }
        if (view === 'chat' && this.isOpen()) requestAnimationFrame(() => this.input?.focus());
    }

    async _connectKey() {
        const input = $('chat-key-input');
        const error = $('chat-key-error');
        const button = $('chat-key-submit');
        const key = input.value.trim();
        error.hidden = true;
        if (!key) return;
        if (!key.startsWith('sk-ant-')) {
            error.textContent = 'That doesn’t look like an Anthropic API key (they start with “sk-ant-”).';
            error.hidden = false;
            return;
        }
        button.disabled = true;
        button.textContent = 'Checking…';
        try {
            await this.agent.verifyKey(key);
            saveApiKey(key, $('chat-key-remember').checked);
            this.apiKey = key;
            input.value = '';
            this._showView('chat');
        } catch (err) {
            const Anthropic = await this.agent.sdk().catch(() => null);
            error.textContent = describeApiError(Anthropic, err).text;
            error.hidden = false;
        } finally {
            button.disabled = false;
            button.textContent = 'Connect';
        }
    }

    // ================================================================ sending

    async send(rawText) {
        const text = String(rawText ?? '').trim();
        if (!text || this.busy) return;
        if (!this.apiKey) {
            this._showView('key');
            return;
        }
        if (this.app._isModalOpen?.()) {
            this._pushItem({ kind: 'note', text: 'Close the open dialog in the editor first, then send again.' });
            return;
        }
        this.input.value = '';
        this._autoGrow();
        const note = this._appNote();
        this._pushItem({ kind: 'user', text });
        const content = note ? [{ type: 'text', text: note }, { type: 'text', text }] : text;
        await this._runTurn(content);
    }

    stop() {
        if (!this.busy || !this.abortController) return;
        this.abortController.abort();
        this._setLockText('Stopping…');
    }

    /** Context Claude can't see from the history: what is on screen, and what changed while it was away. */
    _appNote() {
        const current = JSON.stringify(this.app._serialize());
        let note = null;
        if (this.agent.history.length === 0) {
            const parts = this.api.listComponents();
            const sim = this.api.getSimulation().trim();
            const listed = parts.slice(0, 30).map((p) => (p.value ? `${p.designator} ${p.value}` : p.designator)).join(', ');
            const more = parts.length > 30 ? `, and ${parts.length - 30} more` : '';
            note = parts.length
                ? `[App note: the editor has a circuit with ${parts.length} parts (${listed}${more}). Simulation directives: ${sim ? JSON.stringify(sim) : 'none'}.]`
                : `[App note: the schematic is empty. Simulation directives: ${sim ? JSON.stringify(sim) : 'none'}.]`;
        } else if (this.pendingRevertNote) {
            note = '[App note: the user pressed Revert on one of your earlier turns, restoring the circuit to how it was before that turn. Call get_circuit before relying on what you saw earlier.]';
        } else if (this.lastSeenState && current !== this.lastSeenState) {
            note = '[App note: the user changed the circuit in the editor since your last turn. Call get_circuit before relying on what you saw earlier.]';
        }
        this.pendingRevertNote = false;
        return note;
    }

    async _runTurn(userContent) {
        this.busy = true;
        const turnId = ++this.turnCounter;
        this.abortController = new AbortController();
        const before = this._beginTurnEdits();
        this._setBusyUI(true);

        let outcome = null;
        try {
            outcome = await this.agent.runTurn({
                userContent,
                apiKey: this.apiKey,
                settings: this.settings,
                signal: this.abortController.signal,
                onEvent: (event) => this._onAgentEvent(event),
                runTool: (toolUse) => this._runTool(toolUse),
            });
        } catch (error) {
            this._finishLive();
            if (this.abortController.signal.aborted) {
                outcome = { stop: 'aborted' };
            } else {
                const Anthropic = await this.agent.sdk().catch(() => null);
                const info = describeApiError(Anthropic, error);
                console.error('Claude request failed:', error);
                this._pushItem({ kind: 'error', text: info.text, retry: info.retry });
                if (info.badKey) {
                    forgetApiKey();
                    this.apiKey = null;
                }
                if (info.openSettings) this._showView('settings');
            }
        } finally {
            this._finishLive();
            for (const item of this.items) {
                if (item.kind === 'tool' && (item.status === 'pending' || item.status === 'running')) {
                    Object.assign(item, { status: 'error', label: `${describeAttempt(item.name)} (not run)` });
                }
            }
            const { after, summary } = this._endTurnEdits(before);
            if (summary) {
                this.turns[turnId] = { before, after, summary, reverted: false };
                this._pushItem({ kind: 'turn', turnId, summary });
            }
            this.lastSeenState = JSON.stringify(after);
            this._noteOutcome(outcome);
            this.busy = false;
            this.abortController = null;
            this._setBusyUI(false);
            if (!this.apiKey) this._showView('key');
            this._save();
        }
    }

    _noteOutcome(outcome) {
        switch (outcome?.stop) {
            case 'aborted':
                this._pushItem({ kind: 'note', text: 'Stopped.' });
                break;
            case 'refusal':
                this._pushItem({ kind: 'note', text: 'Claude declined to continue with this request.' });
                break;
            case 'step_limit':
                this._pushItem({ kind: 'note', text: 'Claude paused after many steps. Send “continue” to let it keep going.' });
                break;
            case 'max_tokens':
                this._pushItem({ kind: 'note', text: 'The reply hit the length limit and was cut off.' });
                break;
            default:
                break;
        }
    }

    retry() {
        if (this.busy) return;
        // History ends with the user's message or with tool results: ask Claude to continue from there
        const last = this.agent.history[this.agent.history.length - 1];
        if (!last || last.role !== 'user') return;
        this.items = this.items.filter((item) => item.kind !== 'error');
        this._renderAll();
        this._runTurn(null);
    }

    async newChat() {
        if (this.busy) return;
        if (this.items.length && !window.confirm(`Start a new chat? This conversation will be cleared. The circuit stays as it is, and ${UNDO_KEY} still undoes Claude’s edits.`)) return;
        this.agent.history = [];
        this.items = [];
        this.turns = {};
        this.turnCounter = 0;
        this.usage = { cost: 0, context: 0 };
        this.lastSeenState = null;
        this.pendingRevertNote = false;
        this.toolState.lastRun = null;
        await clearConversation();
        this._showView('chat');
        this._renderAll();
        this._updateMeta();
    }

    // ================================================================ undo, lock and revert

    _beginTurnEdits() {
        const app = this.app;
        app.wireEditor?.finishDrawing?.();
        app.textEditor?.finishEditing?.();
        if (app.clipboard?.isPlacing) app.clipboard.cancelPlacement();
        app._clearSelection?.();
        const before = app._serialize();
        // The whole turn becomes one undo step, recorded in _endTurnEdits
        app.undoManager.disable();
        app.assistantBusy = true;
        return before;
    }

    _endTurnEdits(before) {
        const app = this.app;
        app.undoManager.enable();
        app.assistantBusy = false;
        const after = app._serialize();
        if (sameState(before, after)) return { after, summary: null };
        const summary = summarizeChange(before, after);
        app.undoManager.recordAction(UNDO_TYPES.FULL_STATE, { stateBefore: before, stateAfter: after, description: `Claude: ${summary}` });
        app._saveToLocalStorage();
        app.viewport?.render();
        return { after, summary };
    }

    revertTurn(turnId) {
        const turn = this.turns[turnId];
        if (!turn || turn.reverted || this.busy) return;
        const current = this.app._serialize();
        if (!sameState(current, turn.after)) {
            const ok = window.confirm(`The circuit has changed since this reply. Reverting restores it to how it was before this reply, which also discards the later changes. (${UNDO_KEY} undoes the revert.) Continue?`);
            if (!ok) return;
        }
        const app = this.app;
        app._beginEdit();
        const counters = app.persistence.deserialize(clone(turn.before));
        app._componentCounter = counters.componentCounter;
        app._designatorCounters = counters.designatorCounters;
        app._endEdit('Revert Claude’s changes');
        app.viewport?.render();
        turn.reverted = true;
        this.pendingRevertNote = true;
        this._renderAll();
        this._save();
    }

    _buildEditorLock() {
        const container = document.querySelector('.circuit-editor-container');
        if (!container) return;
        this.lock = el('div', 'chat-editor-lock');
        this.lock.hidden = true;
        const banner = el('div', 'chat-editor-lock-banner');
        banner.append(icon('progress_activity', 'chat-spin'));
        this.lockText = el('span', null, 'Claude is working on the circuit…');
        banner.append(this.lockText);
        const stop = el('button', 'btn btn-secondary btn-small', 'Stop');
        stop.type = 'button';
        stop.addEventListener('click', () => this.stop());
        banner.append(stop);
        this.lock.append(banner);
        // Swallow editing gestures; the canvas stays visible underneath
        for (const type of ['mousedown', 'click', 'dblclick', 'contextmenu', 'wheel', 'dragover', 'drop']) {
            this.lock.addEventListener(type, (event) => {
                if (!banner.contains(event.target)) event.preventDefault();
                event.stopPropagation();
            }, { passive: false });
        }
        container.append(this.lock);
    }

    _setLockText(text) {
        if (this.lockText) this.lockText.textContent = text;
    }

    _setBusyUI(busy) {
        if (this.lock) this.lock.hidden = !busy;
        this._setLockText('Claude is working on the circuit…');
        this.sendBtn.hidden = busy;
        this.stopBtn.hidden = !busy;
        // A turn runs on one model from start to finish, and its cost is tracked at that model's price
        for (const select of this.modelSelects) select.disabled = busy;
        this.log.setAttribute('aria-busy', String(busy));
        this.pane.classList.toggle('is-busy', busy);
        this.toggleBtn?.classList.toggle('is-busy', busy);
        this._renderAll(); // revert/retry buttons are disabled while busy
    }

    // ================================================================ agent events

    _onAgentEvent(event) {
        if (event.type === 'request_start') {
            this._finishLive();
            this.live = { blocks: new Map() };
            this._showWorking(true);
            return;
        }
        if (event.type === 'retry') {
            this._finishLive();
            this._pushItem({ kind: 'note', text: 'Connection hiccup — retrying…' });
            return;
        }
        if (event.type === 'message_done') {
            this._trackUsage(event.message);
            this._finishLive();
            return;
        }
        if (event.type !== 'stream' || !this.live) return;
        const e = event.event;
        if (e.type === 'content_block_start') {
            const block = e.content_block;
            let item = null;
            if (block.type === 'text') item = { kind: 'assistant', text: block.text || '' };
            else if (block.type === 'thinking') item = { kind: 'thinking', text: block.thinking || '' };
            else if (block.type === 'tool_use') {
                item = { kind: 'tool', id: block.id, name: block.name, status: 'pending', label: `${describeAttempt(block.name)}…` };
            }
            if (item) {
                this._pushItem(item);
                // Thinking summaries arrive only once the thinking is done, so keep the dots going meanwhile
                this._showWorking(item.kind === 'thinking');
                this.live.blocks.set(e.index, { item });
            }
        } else if (e.type === 'content_block_delta') {
            const entry = this.live.blocks.get(e.index);
            if (!entry) return;
            if (e.delta.type === 'text_delta') entry.item.text += e.delta.text;
            else if (e.delta.type === 'thinking_delta') entry.item.text += e.delta.thinking;
            else return;
            this._scheduleRefresh(entry);
        } else if (e.type === 'content_block_stop') {
            const entry = this.live.blocks.get(e.index);
            if (entry?.item.kind === 'thinking' && !entry.item.text.trim()) this._removeItem(entry.item);
        }
    }

    _scheduleRefresh(entry) {
        entry.dirty = true;
        if (this._refreshRaf) return;
        this._refreshRaf = requestAnimationFrame(() => {
            this._refreshRaf = null;
            for (const e of this.live?.blocks.values() ?? []) {
                if (!e.dirty) continue;
                e.dirty = false;
                this._refreshNode(e);
            }
        });
    }

    _refreshNode(entry) {
        const stick = this._nearBottom();
        this._rerenderItem(entry.item);
        if (stick) this._scrollToBottom();
    }

    _finishLive() {
        if (!this.live) return;
        for (const entry of this.live.blocks.values()) {
            if (entry.item.kind === 'thinking' && !entry.item.text.trim()) this._removeItem(entry.item);
            else if (entry.dirty) this._refreshNode(entry);
        }
        this.live = null;
        this._showWorking(false);
    }

    async _runTool(toolUse) {
        let item = this.items.find((i) => i.kind === 'tool' && i.id === toolUse.id);
        if (!item) item = this._pushItemReturn({ kind: 'tool', id: toolUse.id, name: toolUse.name });
        Object.assign(item, { status: 'running', label: `${describeAttempt(toolUse.name, toolUse.input)}…` });
        this._rerenderItem(item);
        this._setLockText(`${describeAttempt(toolUse.name, toolUse.input)}…`);

        const out = await executeTool(toolUse.name, toolUse.input ?? {}, { api: this.api, state: this.toolState });

        Object.assign(item, {
            status: out.isError ? 'error' : 'ok',
            label: out.display.label,
            editing: EDITING_TOOLS.has(toolUse.name),
            detail: {
                input: JSON.stringify(toolUse.input ?? {}, null, 1).slice(0, 3000),
                output: (typeof out.content === 'string' ? out.content : out.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')).slice(0, 4000),
            },
        });
        if (out.display.image) item.image = out.display.image;
        this._rerenderItem(item);
        return out;
    }

    _trackUsage(message) {
        const u = message.usage ?? {};
        const price = modelInfo(this.settings.model).price;
        const cost = ((u.input_tokens ?? 0) * price.input
            + (u.output_tokens ?? 0) * price.output
            + (u.cache_read_input_tokens ?? 0) * price.cacheRead
            + (u.cache_creation_input_tokens ?? 0) * price.cacheWrite) / 1e6;
        this.usage.cost += cost;
        this.usage.context = ClaudeAgent.contextTokens(u);
        this._updateMeta();
    }

    _updateMeta() {
        if (!this.meta) return;
        const parts = [];
        if (this.usage.context) parts.push(`${fmtTokens(this.usage.context)} context`);
        if (this.usage.cost) parts.push(`≈ $${this.usage.cost < 0.01 ? this.usage.cost.toFixed(3) : this.usage.cost.toFixed(2)}`);
        this.meta.textContent = parts.join(' · ');
        const long = this.usage.context > LONG_CONTEXT_TOKENS;
        this.meta.classList.toggle('is-warning', long);
        this.meta.title = long
            ? 'This chat is long: each message re-sends the whole conversation, so it costs more and is slower. Start a new chat for unrelated work.'
            : 'Conversation size, and an estimate of what this chat has cost on your Anthropic account.';
    }

    // ================================================================ transcript rendering

    _pushItem(item) {
        this.items.push(item);
        const stick = this._nearBottom();
        this._clearWelcome();
        const node = this._renderItem(item);
        this.nodes.set(item, node);
        const working = this.log.querySelector('.chat-working');
        if (working) working.before(node);
        else this.log.append(node);
        if (stick || item.kind === 'user') this._scrollToBottom();
        return node;
    }

    _pushItemReturn(item) {
        this._pushItem(item);
        return item;
    }

    _removeItem(item) {
        const index = this.items.indexOf(item);
        if (index >= 0) this.items.splice(index, 1);
        this.nodes.get(item)?.remove();
        this.nodes.delete(item);
    }

    _rerenderItem(item) {
        const node = this.nodes.get(item);
        if (!node) return;
        const fresh = this._renderItem(item);
        node.replaceWith(fresh);
        this.nodes.set(item, fresh);
    }

    _renderAll() {
        if (!this.log) return;
        this.nodes = new Map();
        const nodes = this.items.map((item) => {
            const node = this._renderItem(item);
            this.nodes.set(item, node);
            return node;
        });
        this.log.replaceChildren(...nodes);
        if (!this.items.length) this._renderWelcome();
        this._scrollToBottom();
    }

    _renderWelcome() {
        const welcome = el('div', 'chat-welcome');
        welcome.append(icon('auto_awesome', 'chat-welcome-icon'));
        welcome.append(el('h3', null, 'Build circuits by chatting'));
        welcome.append(el('p', null, 'Ask Claude to build, change, simulate or explain the circuit in the editor. You’ll see each edit happen, and every reply can be undone.'));
        const list = el('div', 'chat-suggestions');
        for (const text of SUGGESTIONS) {
            const chip = el('button', 'chat-suggestion', text);
            chip.type = 'button';
            chip.addEventListener('click', () => this.send(text));
            list.append(chip);
        }
        welcome.append(list);
        this.log.append(welcome);
    }

    _clearWelcome() {
        this.log.querySelector('.chat-welcome')?.remove();
    }

    _showWorking(show) {
        this.log.querySelector('.chat-working')?.remove();
        if (!show) return;
        const working = el('div', 'chat-working');
        working.append(el('span', 'chat-dot'), el('span', 'chat-dot'), el('span', 'chat-dot'));
        working.setAttribute('aria-label', 'Claude is thinking');
        this.log.append(working);
        if (this._nearBottom(200)) this._scrollToBottom();
    }

    _renderItem(item) {
        switch (item.kind) {
            case 'user': {
                const node = el('div', 'chat-msg chat-msg-user');
                node.append(el('div', 'chat-bubble', item.text));
                return node;
            }
            case 'assistant': {
                const node = el('div', 'chat-msg chat-msg-assistant');
                const body = el('div', 'chat-md');
                body.innerHTML = renderMarkdown(item.text); // escaped by renderMarkdown
                node.append(body);
                return node;
            }
            case 'thinking': {
                const node = el('details', 'chat-thinking');
                const summary = el('summary');
                summary.append(icon('psychology'), el('span', null, 'Thinking'));
                node.append(summary, el('div', 'chat-thinking-text', item.text));
                return node;
            }
            case 'tool':
                return this._renderTool(item);
            case 'turn':
                return this._renderTurn(item);
            case 'error': {
                const node = el('div', 'chat-error');
                node.append(icon('error'), el('span', null, item.text));
                const isLast = this.items[this.items.length - 1] === item;
                if (item.retry && isLast && !this.busy && this.apiKey) {
                    const btn = el('button', 'btn btn-secondary btn-small', 'Retry');
                    btn.type = 'button';
                    btn.addEventListener('click', () => this.retry());
                    node.append(btn);
                }
                return node;
            }
            case 'note':
            default:
                return el('div', 'chat-note', item.text ?? '');
        }
    }

    _renderTool(item) {
        const node = el('div', `chat-tool chat-tool-${item.status ?? 'ok'}`);
        const head = item.detail ? el('details') : el('div');
        const summary = el(item.detail ? 'summary' : 'div', 'chat-tool-head');
        const statusIcon = {
            pending: icon('more_horiz'),
            running: icon('progress_activity', 'chat-spin'),
            error: icon('error'),
        }[item.status] ?? icon(item.editing ? 'edit' : 'check');
        summary.append(statusIcon, el('span', 'chat-tool-label', item.label ?? item.name));
        head.append(summary);
        if (item.detail) {
            const detail = el('div', 'chat-tool-detail');
            detail.append(el('div', 'chat-tool-detail-title', 'Input'), el('pre', null, item.detail.input));
            detail.append(el('div', 'chat-tool-detail-title', item.status === 'error' ? 'Error' : 'Result'), el('pre', null, item.detail.output));
            head.append(detail);
        }
        node.append(head);
        if (item.image) {
            const img = el('img', 'chat-plot');
            img.src = item.image;
            img.alt = item.label ?? 'Simulation plot';
            img.title = 'Click to enlarge';
            img.addEventListener('click', () => this.api.showImages?.([{ image: item.image, title: item.label }]));
            node.append(img);
        }
        return node;
    }

    _renderTurn(item) {
        const turn = this.turns[item.turnId];
        const node = el('div', 'chat-turn');
        node.append(icon(turn?.reverted ? 'undo' : 'difference'));
        node.append(el('span', 'chat-turn-summary', turn?.reverted ? `Reverted: ${item.summary}` : item.summary));
        if (turn && !turn.reverted) {
            const btn = el('button', 'btn btn-secondary btn-small', 'Revert');
            btn.type = 'button';
            btn.title = 'Restore the circuit to how it was before this reply';
            btn.disabled = this.busy;
            btn.addEventListener('click', () => this.revertTurn(item.turnId));
            node.append(btn);
        }
        return node;
    }

    _nearBottom(slack = 80) {
        return this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < slack;
    }

    _scrollToBottom() {
        this.log.scrollTop = this.log.scrollHeight;
    }

    _autoGrow() {
        this.input.style.height = 'auto';
        this.input.style.height = `${Math.min(this.input.scrollHeight, 180)}px`;
    }

    _save() {
        saveConversation({
            version: CONVERSATION_VERSION,
            history: this.agent.history,
            items: this.items,
            turns: this.turns,
            turnCounter: this.turnCounter,
            usage: this.usage,
            lastSeenState: this.lastSeenState,
            pendingRevertNote: this.pendingRevertNote,
        });
    }
}

/** The drawn wire segments by position (part pins are wire nodes too, so nodes alone change with parts). */
function wireKey(state) {
    const nodes = new Map((state.wires?.nodes ?? []).map((n) => [n.id, `${n.x},${n.y}`]));
    return (state.wires?.segments ?? [])
        .map((s) => [nodes.get(s.nodeId1), nodes.get(s.nodeId2)].sort().join('-'))
        .sort()
        .join('|');
}

/** "Added 3 parts · rewired · changed the simulation" */
function summarizeChange(before, after) {
    const index = (state) => new Map((state.components ?? []).map((c) => [c.id, JSON.stringify(c)]));
    const a = index(before);
    const b = index(after);
    let added = 0;
    let removed = 0;
    let changed = 0;
    for (const [id, json] of b) {
        if (!a.has(id)) added++;
        else if (a.get(id) !== json) changed++;
    }
    for (const id of a.keys()) if (!b.has(id)) removed++;
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const parts = [];
    if (added) parts.push(`added ${plural(added, 'part')}`);
    if (removed) parts.push(`removed ${plural(removed, 'part')}`);
    if (changed) parts.push(`changed ${plural(changed, 'part')}`);
    if (wireKey(before) !== wireKey(after)) parts.push('rewired');
    if (!sameState(before.probes, after.probes)) parts.push('changed probes');
    if (!sameState(before.simulation, after.simulation)) parts.push('changed the simulation');
    if (!parts.length) parts.push('edited the circuit');
    const text = parts.join(' · ');
    return text.charAt(0).toUpperCase() + text.slice(1);
}
