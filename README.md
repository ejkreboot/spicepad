# SpicePad

A modern, browser-based circuit simulator built with vanilla JavaScript and powered by ngspice. SpicePad provides an intuitive visual interface for designing, simulating, and analyzing electronic circuits.

## Features

### Circuit Editor
- **Visual Circuit Design**: Drag-and-drop component placement with automatic wire routing
- **Component Library**: Built-in library of common components (resistors, capacitors, inductors, voltage/current sources, etc.)
- **Custom Components**: Import and manage custom component libraries
- **Probes**: Add voltage and current probes directly on the schematic
- **Undo/Redo**: Undo/redo support
- **Auto-Save**: Automatic local storage backup of your work
- **Stray Wire Cleanup**: The broom button selects wires that connect to nothing (floating pieces, and dead-end stubs not ending at a pin, junction or probe) and zooms to them, so Delete removes them. Export and Run warn first if any exist.
- **KiCad Export**: Export the schematic as a zipped KiCad 7+ project: a folder with the `.kicad_pro`, the `.kicad_sch` (nets, labels and a ground power flag included) and a `SpicePad.kicad_sym` library of its symbols. Unzip it and open the `.kicad_pro` in KiCad, or import the zip into EasyEDA Pro with File → Import → KiCad.

### Simulation Capabilities
- **DC Sweep Analysis**: Sweep voltage/current sources and plot results
- **AC Analysis**: Frequency response analysis with Bode plots
- **Transient Analysis**: Time-domain simulation
- **Operating Point**: DC operating point calculation
- **Custom SPICE Commands**: Direct SPICE netlist editing for advanced users

### Results Visualization
- **Interactive Plots**: Powered by Plotly.js for professional-quality charts
- **Resizable Panel**: Drag the resize handle to adjust plot size
- **Multiple Plot Types**: Time-domain, frequency-domain, and X-Y plots
- **Export Options**: Download plots as images

### Symbol Editor
- Create custom component symbols with pins and primitives
- Define electrical properties and SPICE models
- Export and share symbol libraries

## Getting Started

### Prerequisites
- Node.js (v16 or higher)
- npm or yarn

### Installation

1. Clone the repository:
```bash
git clone <repository-url>
cd spicepad
```

2. Install dependencies:
```bash
npm install
```

3. Start the development server:
```bash
npm run dev
```

4. Open your browser and navigate to the local development URL (typically `http://localhost:5173`)

### Building for Production

```bash
npm run build
```

The built files will be in the `dist/` directory.

## Usage

### Creating a Circuit

1. **Add Components**: Click components from the left sidebar to place them on the canvas
2. **Wire Components**: Use the Select tool or click between component pins to create wires
3. **Add Probes**: Switch to Probe tool (P) and click on wires to add voltage probes, or on components for current probes
4. **Configure Simulation**: Click the "Simulation" button to set up analysis parameters
5. **Run**: Press the "Run" button (⌘↵) to simulate and view results

### Keyboard Shortcuts

- `S` - Select tool
- `P` - Probe tool
- `D` - Delete tool
- `F` - Zoom to fit the whole circuit
- `⌘↵` (Cmd+Enter) - Run simulation
- `⌘Z` - Undo
- `⌘⇧Z` - Redo
- Mouse wheel - Zoom in/out
- Middle mouse drag - Pan canvas

### Resizing the Results Panel

Hover between the circuit canvas and the Results panel to reveal the resize handle (vertical dots). Click and drag left or right to adjust the panel width.

## Automation API (`window.spicepad`)

The circuit editor page (`/sim`) exposes a scripting API on `window.spicepad`, defined in [`src/circuit_editor/AutomationApi.js`](src/circuit_editor/AutomationApi.js). It lets you drive SpicePad from the browser console, or lets an AI agent (e.g. a Claude session with browser tools) control it by running JavaScript in the page. Every function returns plain JSON-friendly data.

```js
spicepad.help()                          // list of functions and what they do
spicepad.listComponents()                // [{ designator, value, type, name }]
spicepad.setValue('R15', '2.2k')         // returns { designator, previous, value }
const r = await spicepad.run({ sim: 'tran 10u 10m', from: 5e-3 })
r.analyses[0].vectors.map(v => [v.name, v.stats])
```

| Function | What it does |
| --- | --- |
| `help()` | API version and a one-line description of each function. |
| `listComponents()` | Placed parts (net flags excluded) with designator, value and type. |
| `getValue(designator)` / `setValue(designator, value)` | Read or change a part's value text. Designators are case-insensitive. `setValue` throws for subcircuit instances, saves to local storage and re-renders. |
| `listNets()` | Net names as they appear in the generated netlist. |
| `listProbes()` | Placed probes and the net or source each measures. |
| `getSimulation()` / `setSimulation(text)` | Read or replace the simulation directives box. |
| `getNetlist({ sim })` | The netlist the editor would run, plus analysis type, plotted signals, net names and probe info. |
| `run(opts)` | Simulate in a **private ngspice worker** (does not touch the Run button, plots or debug console). See options below. |
| `runEditor()` | Press the editor's Run button, wait, and return `lastEditorRun()`. Use this to reproduce exactly what a user sees. |
| `lastEditorRun()` | Summary of the most recent Run-button results (vector names, probes, signals). |
| `plotImage(result, opts)` | Draw one analysis of a `run()` result as an image styled like the editor's plots. See below. |
| `capturePlots(opts)` | Images of the plots the editor is showing: Run-button results and the Compare view, if it is open. Operating-point tables are skipped. Returns `[{ id, title, format, width, height, image }]`. |
| `showImages(images)` / `hideImages()` | Show images (from `plotImage`/`capturePlots`, or data URLs) in a full-page overlay so a browser screenshot can see them. Click the overlay to close it. |
| `saveCircuit()` / `loadCircuit(json)` | Serialize the circuit (same JSON as the Save button) or replace it from an object or string. Loading clears undo history. |

`run()` options:

- `sim` – directives such as `'tran 10u 10m'` or `'ac dec 20 1 1meg'`; defaults to the editor's directives box (or `op` if empty).
- `netlist` – a complete netlist to run instead of the editor circuit.
- `signals` – vector names to return (e.g. `['v(out)']`) or `'all'`. Defaults to the probed signals for the editor circuit, or every top-level vector for a raw netlist.
- `internal` – with `signals: 'all'`, also include subcircuit-internal vectors (names containing a `.`).
- `maxPoints` – downsample returned arrays to at most this many points (default 2000, `0` = no limit).
- `from` / `to` – sweep window (time or frequency) used for the per-vector stats.
- `raw` – also return the untouched analyses as `rawAnalyses`.

`run()` returns `{ success, failureMessage, analyses, measurements, log: { stdout, stderr }, netlist }`. Each analysis has `sweep`, `points`, `missingSignals` and `vectors`. Real vectors carry `values` and `stats` (`min`, `max`, `pp`, `mean`, `rms`, `first`, `last`); complex (AC) vectors carry `magnitudeDb`, `phaseDeg` and `stats` (`peakDb`, `peakAt`, `minDb`, `minAt`). Operating-point analyses return `scalars` instead. Results of `meas` statements are parsed from ngspice output into `measurements` (lower-cased names). Only one `run()` can be in progress at a time.

### Capturing plots

```js
const r = await spicepad.run({ sim: 'ac dec 20 10 1meg', signals: ['v(out)'] })
const shot = await spicepad.plotImage(r, { scale: 'db', show: true })  // shot.image is a PNG data URL
await spicepad.runEditor()
await spicepad.capturePlots({ show: true })                            // what the Results panel shows
spicepad.hideImages()
```

`plotImage(result, opts)` options: `analysis` (index into `result.analyses`, default 0), `signals` (vector names to draw, default all in the analysis), `scale` (`'db'`, `'v'` or `'phase'` for AC; default `'db'`), `title`. Both `plotImage` and `capturePlots` take `format` (`'png'`, `'svg'`, `'jpeg'`, `'webp'`; default PNG), `width`/`height` (default 800×400) and `show` (also open the overlay). `plotImage` uses the arrays in the result, so pass a larger `maxPoints` to `run()` for finer detail. It throws for analyses without a sweep, such as `op`.

Images come back as data URLs, which are large (around 50–100 KB). An agent that only needs to look at a plot should use `show: true` and take a screenshot, and return something small from the call, such as `(await spicepad.capturePlots({ show: true })).length`, so the data URL does not end up in its tool output.

## Architecture

SpicePad is built with a clean, modular architecture:

- **CanvasViewport**: Manages canvas transforms, rendering, and viewport state
- **WireGraph**: Maintains wire topology and connectivity data
- **WireEditor**: Handles user interactions for wire editing
- **ComponentManager**: Manages component lifecycle and rendering
- **SelectionManager**: Handles selection, dragging, and multi-select operations
- **ProbeManager**: Manages voltage and current probes
- **NetlistGenerator**: Converts visual circuit to SPICE netlist
- **UndoManager**: Provides undo/redo functionality

## Technology Stack

- **Frontend**: Vanilla JavaScript (ES6+)
- **Build Tool**: Vite
- **Plotting**: Plotly.js
- **Simulation Engine**: ngspice shared library (WebAssembly) loaded from `public/lib`
- **Storage**: IndexedDB (via idb-keyval)
- **Styling**: CSS3 with modern layout techniques

## Project Structure

```
spicepad/
├── src/
│   ├── circuit_editor/     # Main circuit editor
│   │   ├── CanvasViewport.js
│   │   ├── Component.js
│   │   ├── ComponentManager.js
│   │   ├── WireEditor.js
│   │   ├── WireGraph.js
│   │   ├── ProbeManager.js
│   │   ├── NetlistGenerator.js
│   │   ├── SelectionManager.js
│   │   ├── UndoManager.js
│   │   └── AutomationApi.js  # window.spicepad scripting API
│   ├── symbol_editor/      # Symbol/component editor
│   ├── common/              # Shared utilities and libraries
│   └── style.css           # Global styles
├── public/                  # Static assets and ngspice files
├── circuit_editor.html      # Circuit editor page
├── symbol_editor.html       # Symbol editor page
├── index.html              # Landing page
└── vite.config.js          # Build configuration
```

## Contributing

Contributions are welcome! Please feel free to submit issues and pull requests.

## License

MIT License

Copyright (c) 2026 Eric J. Kort

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


## Acknowledgments

- Built with [ngspice](http://ngspice.sourceforge.net/) for circuit simulation
- Plotting powered by [Plotly.js](https://plotly.com/javascript/)
- Icons from [Google Material Symbols](https://fonts.google.com/icons)
- Code developed with assistance from Claude Sonnet 4.5, Claude Opus 4.5, and GPT 5.1 Codex Max
