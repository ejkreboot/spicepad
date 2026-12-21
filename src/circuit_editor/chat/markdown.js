/**
 * A small, safe Markdown renderer for chat replies.
 *
 * Everything is HTML-escaped first; only the tags this file writes reach the page,
 * so model output can never inject markup or script (which matters here: the page
 * holds the user's API key). Supports paragraphs, line breaks, fenced and inline
 * code, bold, italics, headings (rendered as bold lines), bullet and numbered
 * lists, and http(s) links.
 */

const escapeHtml = (s) => s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

function inline(text) {
    // Inline code first, protected from the other rules
    const codes = [];
    let out = escapeHtml(text).replace(/`([^`\n]+)`/g, (_, code) => {
        codes.push(code);
        return `\u0000${codes.length - 1}\u0000`;
    });
    out = out
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
            (_, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`)
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
        .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
    // eslint-disable-next-line no-control-regex
    return out.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
}

export function renderMarkdown(source) {
    const text = String(source ?? '').replace(/\r\n/g, '\n');
    const html = [];
    // Split out fenced code blocks; an unterminated fence (still streaming) runs to the end
    const parts = text.split(/^```[^\n]*\n?/m);
    parts.forEach((part, i) => {
        if (i % 2 === 1) {
            html.push(`<pre><code>${escapeHtml(part.replace(/\n$/, ''))}</code></pre>`);
        } else {
            html.push(renderBlocks(part));
        }
    });
    return html.join('');
}

function renderBlocks(text) {
    const out = [];
    const lines = text.split('\n');
    let paragraph = [];
    let list = null; // { type: 'ul' | 'ol', items: [] }

    const flushParagraph = () => {
        if (paragraph.length) out.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
        paragraph = [];
    };
    const flushList = () => {
        if (list) out.push(`<${list.type}>${list.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${list.type}>`);
        list = null;
    };

    for (const raw of lines) {
        const line = raw.trimEnd();
        const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
        const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
        const heading = line.match(/^\s*#{1,6}\s+(.*)$/);
        if (!line.trim()) {
            flushParagraph();
            flushList();
        } else if (bullet || numbered) {
            flushParagraph();
            const type = bullet ? 'ul' : 'ol';
            if (list && list.type !== type) flushList();
            list ??= { type, items: [] };
            list.items.push((bullet || numbered)[1]);
        } else if (heading) {
            flushParagraph();
            flushList();
            out.push(`<p class="chat-md-heading"><strong>${inline(heading[1])}</strong></p>`);
        } else if (list && /^\s{2,}\S/.test(raw)) {
            list.items[list.items.length - 1] += ` ${line.trim()}`; // continuation of a list item
        } else {
            flushList();
            paragraph.push(line);
        }
    }
    flushParagraph();
    flushList();
    return out.join('');
}

export { escapeHtml };
