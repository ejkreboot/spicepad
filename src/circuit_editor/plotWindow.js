/**
 * The Results panel can live in this page or in its own window (see ResultsPanel.js).
 * Plotly binds its mouse handling to the window it was loaded in, so a plot must be
 * drawn by the Plotly of the window its element is in. These helpers find that window.
 */

/** The window an element is currently shown in */
export function windowOf(el) {
    return el?.ownerDocument?.defaultView || window;
}

/** The Plotly belonging to an element's window, or undefined if it isn't loaded */
export function plotlyFor(el) {
    return windowOf(el).Plotly;
}

/**
 * Run a callback on the next frame of the element's window. Browsers pause animation
 * frames in hidden or covered windows, so a timer stands in when none comes.
 */
export function onNextFrame(el, callback) {
    let done = false;
    const run = () => {
        if (done) return;
        done = true;
        callback();
    };
    windowOf(el).requestAnimationFrame(run);
    setTimeout(run, 250);
}
