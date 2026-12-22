/**
 * Storage for the Claude chat pane: the user's Anthropic API key, chat settings,
 * and the saved conversation.
 *
 * The API key never leaves this browser except in requests to api.anthropic.com.
 * "Remember on this device" keeps it in localStorage; otherwise it lives in
 * sessionStorage and is gone when the tab closes.
 */
import { createStore, get as idbGet, set as idbSet, del as idbDel } from 'idb-keyval';

const KEY_NAME = 'spicepad_anthropic_api_key';
const SETTINGS_NAME = 'spicepad_chat_settings';
const CONVERSATION_KEY = 'conversation';

export const MODELS = [
    { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', note: 'Most capable', price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, fallbacks: true },
    { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6', note: 'Faster, about half the cost', price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, fallbacks: true },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', note: 'Fastest, cheapest; weaker at layout', price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, fallbacks: false },
];

// Saved choices from earlier versions move to the same tier, not to the default model
const REPLACED_MODELS = {
    'claude-opus-5-5': 'claude-opus-5-6',
    'claude-sonnet-5-5': 'claude-sonnet-5-6',
};

export const EFFORTS = [
    { id: 'low', label: 'Low (quick answers)' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High (careful building)' },
];

const DEFAULT_SETTINGS = { model: MODELS[0].id, effort: 'high', open: false, width: 380 };

export function modelInfo(id) {
    return MODELS.find((m) => m.id === id) ?? MODELS[0];
}

// ----------------------------------------------------------------- API key

export function loadApiKey() {
    try {
        return localStorage.getItem(KEY_NAME) || sessionStorage.getItem(KEY_NAME) || null;
    } catch {
        return null;
    }
}

export function isKeyRemembered() {
    try {
        return Boolean(localStorage.getItem(KEY_NAME));
    } catch {
        return false;
    }
}

export function saveApiKey(key, remember) {
    forgetApiKey();
    (remember ? localStorage : sessionStorage).setItem(KEY_NAME, key);
}

export function forgetApiKey() {
    try {
        localStorage.removeItem(KEY_NAME);
        sessionStorage.removeItem(KEY_NAME);
    } catch {
        // storage unavailable: nothing to forget
    }
}

export function maskKey(key) {
    if (!key) return '';
    return key.length > 16 ? `${key.slice(0, 10)}…${key.slice(-4)}` : '••••';
}

// ----------------------------------------------------------------- settings

export function loadSettings() {
    try {
        const saved = JSON.parse(localStorage.getItem(SETTINGS_NAME) || '{}');
        const settings = { ...DEFAULT_SETTINGS, ...saved };
        settings.model = REPLACED_MODELS[settings.model] ?? settings.model;
        if (!MODELS.some((m) => m.id === settings.model)) settings.model = DEFAULT_SETTINGS.model;
        if (!EFFORTS.some((e) => e.id === settings.effort)) settings.effort = DEFAULT_SETTINGS.effort;
        return settings;
    } catch {
        return { ...DEFAULT_SETTINGS };
    }
}

export function saveSettings(settings) {
    try {
        localStorage.setItem(SETTINGS_NAME, JSON.stringify(settings));
    } catch {
        // not fatal
    }
}

// ----------------------------------------------------------------- conversation

let store;
const chatStore = () => (store ??= createStore('spicepad-chat', 'state'));

export async function loadConversation() {
    try {
        return (await idbGet(CONVERSATION_KEY, chatStore())) ?? null;
    } catch (error) {
        console.warn('Could not load the saved chat:', error);
        return null;
    }
}

export async function saveConversation(state) {
    try {
        await idbSet(CONVERSATION_KEY, state, chatStore());
    } catch (error) {
        console.warn('Could not save the chat:', error);
    }
}

export async function clearConversation() {
    try {
        await idbDel(CONVERSATION_KEY, chatStore());
    } catch {
        // not fatal
    }
}
