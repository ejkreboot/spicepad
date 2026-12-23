# SpicePad

A modern, browser-based circuit simulator built with vanilla JavaScript and powered by ngspice. SpicePad provides an intuitive visual interface for designing, simulating, and analyzing electronic circuits.

## Features

### Circuit Editor
- **Visual Circuit Design**: Drag-and-drop component placement with automatic wire routing
- **Component Library**: Built-in library of common components (resistors, capacitors, inductors, voltage/current sources, etc.)
- **Custom Components**: Import and manage custom component libraries
- **Probes**: Add voltage and current probes directly on the schematic
- **Undo/Redo**: Undo/redo support
- **Copy/Paste**: Copy, cut, paste and duplicate parts, subcircuits, wires, labels and probes
- **Auto-Save**: Automatic local storage backup of your work
- **Stray Wire Cleanup**: The broom button selects wires that connect to nothing (floating pieces, and dead-end stubs not ending at a pin, junction or probe) and zooms to them, so Delete removes them; wires too short to see are ringed. Stray wire under 1 px long is removed automatically, with a status-bar note. Export warns first if any exist.
- **Image and PDF Export**: **Export → PNG image** or **PDF** saves the schematic without grid lines, selection or cursor, cropped to its contents. The PDF page is the size of the drawing and holds a high-resolution image, so its text can't be selected.
- **KiCad Export**: **Export → KiCad project** saves the schematic as a zipped KiCad 7+ project: a folder with the `.kicad_pro`, the `.kicad_sch` (nets, labels and a ground power flag included) and a `SpicePad.kicad_sym` library of its symbols. Unzip it and open the `.kicad_pro` in KiCad, or import the zip into EasyEDA Pro with File → Import → KiCad.
- **EasyEDA Pro Export**: **Export → EasyEDA Pro project** saves the schematic as a zipped `.eprj3` folder project for the EasyEDA Pro desktop app, 4.1 or later. Unzip it and open the `.eprj3`. Net flags and grounds arrive as real EasyEDA net flags, and parts chosen in the Parts window as LCSC devices. Those with a [known footprint](#choosing-jlcpcb-parts) carry it, ready for a board layout; the status bar lists the parts without one, which need a footprint assigned in EasyEDA first. A net carrying several flag names gets one of them, since EasyEDA allows only one.
- **JLCPCB Parts**: The **Parts** button matches components to real JLCPCB parts. **Export → BOM for JLCPCB** lists them for assembly, and the KiCad and EasyEDA Pro exports carry the part numbers and footprints. See [Choosing JLCPCB parts](#choosing-jlcpcb-parts).

### Simulation Capabilities
- **DC Sweep Analysis**: Sweep voltage/current sources and plot results
- **AC Analysis**: Frequency response analysis with Bode plots
- **Transient Analysis**: Time-domain simulation
- **Operating Point**: DC operating point calculation
- **Custom SPICE Commands**: Direct SPICE netlist editing for advanced users

### Results Visualization
- **Interactive Plots**: Powered by Plotly.js for professional-quality charts
- **Resizable Panel**: Drag the resize handle to adjust plot size
- **Closable Panel**: Close the results to give the schematic their space, or open them in a separate window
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
- `⌘C` / `⌘X` - Copy / cut the selection (or the part under the mouse)
- `⌘V` - Paste: the copy follows the mouse; click to drop it, `Esc` to cancel
- `⌘D` - Duplicate the selection (or the part under the mouse)
- Mouse wheel - Zoom in/out
- Middle mouse drag - Pan canvas

### Resizing the Results Panel

Hover between the circuit canvas and the Results panel to reveal the resize handle (vertical dots). Click and drag left or right to adjust the panel width.

### Closing or Popping Out the Results Panel

The **×** in the Results header closes the panel. Run and **Results** buttons then appear in the circuit toolbar; either one, or ⌘↵, brings the panel back. The choice is remembered on reload.

The button beside it opens the results in their own window, which keeps working with the editor: Run, Compare, zoom and ⌘↵ all work there. Close that window, or press its dock button, to put the panel back. If nothing opens, allow pop-ups for the site. Reloading or leaving the editor closes the window. Code: [`ResultsPanel.js`](src/circuit_editor/ResultsPanel.js).

### Choosing JLCPCB Parts

**Parts** in the toolbar lists the circuit's components, identical ones together. **Find matches** suggests a part for each; **Use** accepts one, **Use all suggestions** accepts them all, and **Choose** searches by part number, LCSC number or keywords.

- **Matched automatically**: resistors (1 % or better), ceramic capacitors, and the built-in diode and transistor models, which map to surface-mount equivalents (2N3904 → MMBT3904). LEDs, polarized capacitors, inductors and subcircuits are chosen by hand. Voltage and current sources are left out.
- **Order of suggestions**: well-stocked or unknown stock first, then Basic, Preferred and Extended, then price.
- **Values are read as SPICE reads them**: `1M` is 1 mΩ (use `1Meg`), and `4k7` is not understood.
- **Changing a value or model** after choosing a part cancels the choice; changing it back restores it.
- **Footprints for EasyEDA Pro**: using a part looks up EasyEDA's own footprint and pin names for it, and saves them with the circuit. Pins are matched to pads by name (`IN+`, `VCC`, `G`…). Where the names do not settle it, as for an unmarked electrolytic, the window asks which pad each pin goes to. Exporting looks up any that are still missing. If a part has no usable drawing, common packages get a land pattern drawn by SpicePad ([`easyEdaFootprints.js`](src/circuit_editor/parts/easyEdaFootprints.js)), and parts left without one stay in the schematic but off the PCB, since EasyEDA will not start a board while any part lacks a footprint. The status bar lists them after an export; to add one later, choose a part and pads in SpicePad and export again, or in EasyEDA assign a footprint and set **Convert to PCB** to yes. The manufacturer and value are written as EasyEDA has them, so its Device Standardization check passes. EasyEDA's footprints belong to EasyEDA, so only this export uses them.
- **Dual and quad op-amps**: symbols given a part that holds several amplifiers share chips (`U1`, `U2`…), in the order of their designators. The Parts window lists what is in each chip and lets you swap symbols. Only symbols on the same supply nets share one. The EasyEDA Pro export places each chip once, as a multi-part component, and the BOM counts chips; unused amplifiers are pointed out. The KiCad export still has one part per symbol.
- **Footprints for KiCad**: the export names the KiCad library footprint, and renumbers the symbol's pins to its pads, only where the numbering is known: chip resistors, capacitors and LEDs, common diode packages, and the MMBT3904/3906/2222A/2907A. Set the others in KiCad.
- **Check footprints and pins** against the part's datasheet before ordering boards.
- **Placement file**: JLCPCB assembly also needs component positions, which come from the PCB layout in KiCad or EasyEDA.

Searches go to [jlcsearch](https://docs.tscircuit.com/web-apis/jlcsearch-api), an independent index of JLCPCB's catalog, and send only values and search text. Its stock and prices can be out of date, so check them on JLCPCB before ordering. Footprints come from easyeda.com, by part number, through a small server function ([`src/pages/api/footprint`](src/pages/api/footprint)), since EasyEDA does not let other sites' pages read them; that address is undocumented and may change. Code: [`src/circuit_editor/parts`](src/circuit_editor/parts).

## Chat with Claude

The circuit editor has a chat pane (the **Claude** button in the header, or ⌘. / Ctrl+.) where you can ask Claude to build, change, simulate and explain circuits. Claude works through the same operations as the [Automation API](#automation-api-windowspicepad) (placing parts, drawing wires, setting directives, running simulations, plotting), and you watch the schematic change as it works. Code: [`src/circuit_editor/chat/`](src/circuit_editor/chat/).

- **Your own API key.** On first use the pane asks for an Anthropic API key ([create one in the Claude Console](https://platform.claude.com/settings/keys)), checks it with a free request, and keeps it in this browser only: in `localStorage` with "Remember on this device", otherwise in `sessionStorage` for the tab. Requests go straight from the browser to `api.anthropic.com`; usage is billed to that key's account. Settings (gear icon) change the model and effort and remove the key.
- **Choice of model.** Pick Claude Opus 5.6, Sonnet 5.6 or Haiku 5.5 in the menu under the message box (or in Settings). You can switch between messages in the same chat; the menu is locked while Claude is replying. The list is `MODELS` in `chatStore.js`.
- **One undo step per reply.** While Claude works, the schematic is locked (Stop is on the banner and in the chat). Everything a reply changed is a single undo step (⌘Z), and the reply's summary in the chat has a **Revert** button.
- **Stays in sync.** If you edit or revert between messages, the next message tells Claude so it re-reads the circuit.
- **What Claude can do.** A fixed set of tools (`chatTools.js`): read the circuit, list part types, add/delete parts and subcircuits, set values, add/delete wires, check connectivity, set the simulation directives, run a background simulation (statistics and `meas` results), show a plot or a picture of the schematic in the chat (Claude sees it too), and press the editor's Run button. There is deliberately no "run JavaScript" tool.
- **Cost.** The pane footer shows the conversation size and an estimated cost for the chat; long chats re-send the whole conversation each turn, so start a new chat for unrelated work. Prompt caching keeps repeat context cheap.
- The conversation is saved in IndexedDB and restored on reload. **New chat** clears it (the circuit is untouched).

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
| `listComponents()` | Placed parts (net flags excluded) with designator, value, type (`primitive`/`subcircuit`), id, position and rotation. |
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
| `exportSchematic(opts)` | The schematic as a PNG, JPEG, WebP or PDF, without grid lines. See below. |
| `saveCircuit()` / `loadCircuit(json)` | Serialize the circuit (same JSON as the Save button) or replace it from an object or string. Each subcircuit's `.subckt` text is stored once in a top-level `subcircuits` table and parts point at it by `definitionRef`; files without the table still load. Loading clears undo history. |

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

### Exporting the schematic

```js
const shot = await spicepad.exportSchematic()                       // shot.image is a PNG data URL
await spicepad.exportSchematic({ format: 'pdf', download: 'rc-filter.pdf' })
(await spicepad.exportSchematic({ maxSize: 1200, show: true })).width   // look at it in a screenshot
```

Draws the whole schematic, whatever the editor's zoom, cropped to its contents and without the grid, selection, cursor or red unconnected-pin marks. Options:

- `format` – `'png'` (default), `'jpeg'`, `'webp'` or `'pdf'` (one page the size of the drawing, holding a lossless image).
- `scale` – pixels per schematic unit, default 4 (100% zoom on screen is 1). Reduced for schematics too large for a browser canvas.
- `maxSize` – cap on the longer side, in pixels.
- `padding` – margin in schematic units, default 20.
- `background` – a CSS color, default white, or `'transparent'` (PNG and WebP only).
- `probes` – `false` leaves the probes out.
- `download` – `true` or a file name also saves it as a file.
- `show` – also open it in the overlay.

Returns `{ format, width, height, scale, image }`, with the data URL in `pdf` instead of `image` for a PDF. Throws if the schematic is empty.

### Building circuits

Parts, subcircuits and wires can be added and removed through the API ([`SchematicApi.js`](src/circuit_editor/SchematicApi.js)). Each edit is one undo step and is autosaved, like an edit made with the mouse.

```js
spicepad.newCircuit()                                   // empty schematic, keeps the sim directives
spicepad.addPart({ type: 'ac_voltage', designator: 'V1', value: 'AC 1', anchor: '1', at: [100, 200], rotation: 90 })
spicepad.addPart({ type: 'resistor', value: '1k', anchor: '1', at: [160, 140] })     // gets the next free R
spicepad.addPart({ type: 'capacitor', value: '159n', anchor: 'A', at: [260, 200], rotation: 90 })
spicepad.addPart({ type: 'ground', anchor: 'GND', at: [100, 300] })
spicepad.addPart({ type: 'net_flag', designator: 'VOUT', anchor: '1', at: [260, 200] })
spicepad.addWire({ from: 'V1.1', to: 'R1.1', route: 'vh' })
spicepad.addWire({ from: 'R1.2', to: 'C1.1' })
spicepad.addWire({ from: 'V1.2', to: 'GND' })
spicepad.addWire({ from: 'C1.2', to: [100, 270], route: 'vh' })  // lands mid-wire: makes a T junction
spicepad.getConnectivity()
// { nets: [{ net: '0', pins: ['V1.2', 'C1.2'], ground: true },
//          { net: '1', pins: ['V1.1', 'R1.1'] },
//          { net: 'VOUT', pins: ['R1.2', 'C1.1'], flags: ['VOUT'] }], unconnectedPins: [] }
```

Coordinates are world units on a 10-unit grid. **Pins** are written `<designator>.<pin>`, where the pin is its id or its name (`R1.1`, `R1.A`, `Q1.B`); a one-pin part such as `GND` needs no pin. Parts are named by designator or by the `id` that `addPart` returns. Net flags and grounds share names, so use their id when there is more than one.

| Function | What it does |
| --- | --- |
| `listPartTypes({ search })` | Library part types: `type` (pass to `addPart`), kind, designator prefix, default value, size, and pins with their offsets from the symbol's top-left. |
| `getPart(ref)` | One placed part: id, designator, type, kind, value (or subcircuit and params), position, rotation, bounds, and each pin's `ref`, position and current net. |
| `addPart(opts)` | Place a part; returns `getPart()` of it, plus `warnings`. Options below. |
| `listSubcircuits()` | Subcircuits that can be placed by name: library symbols (`source: 'library'`) and ones already used in this circuit (`source: 'circuit'`), with pins, params and `usedBy`. |
| `addSubcircuit(opts)` | Place a saved subcircuit by `name`, or a new one from `.subckt` text in `definition` (the palette's Subcircuit tool without the dialog). Takes the same placement options as `addPart`, and `params` (e.g. `{ ratio: 0.25 }`, checked against the `.subckt` line). A clashing name is renamed and a warning says so. |
| `deletePart(ref, { keepWires })` | Delete a part. As in the editor, wire segments touching its pins go too; with `keepWires: true` they stay, so a replacement placed on the same pins reconnects. A flag or ground sitting on another part's pin never takes that pin's connection with it. |
| `addWire(opts)` | Draw a wire. Options below. |
| `listWires()` | Every wire run, from pin, junction or loose end to the next, through its bends: `{ from, to, points, net }`. |
| `deleteWire(target)` | Delete one wire run, named by a point on it (`[x, y]`), by its ends (`{ from: 'R1.2', to: 'C1.1' }`), or by a wire object from `addWire`/`listWires` (removes exactly its points). |
| `getConnectivity()` | `{ nets, unconnectedPins, warnings }`. Each net lists its element pins, the net flags naming it, voltage probes on it, and `ground: true` for node 0. `unconnectedPins` are pins alone on their net. `warnings` lists pins and wire ends that sit on a wire without being joined to it, which look connected on screen but are not. |
| `newCircuit({ keepSimulation })` | Empty the schematic as one undo step; the directives box is kept unless `keepSimulation: false`. |

`addPart` options:

- `type` – a type from `listPartTypes()`; its display name or subcircuit name also work if unambiguous.
- `designator` – optional; defaults to the next free one (`R3`). Must be unused. For a `net_flag` it is the net's name, and is required.
- `value` – value text (`'10k'`, `'AC 1'`, `'DC 5'`); defaults to the library default. Subcircuits take `params` instead.
- `x`, `y` – top-left of the unrotated symbol; or `at: [x, y]` with `anchor: '<pin>'` to put that pin at the point, which is usually easier.
- `rotation` – `0`, `90`, `180` or `270` (clockwise, about the symbol's center).
- `snap` – default `true`: pins are put on the grid (the part moves less than half a grid step, and a warning says so).

Warnings come back when the part overlaps another, or when a pin lands in the middle of a wire: as in the editor, only one-pin symbols (flags, grounds) join a wire they are dropped on, so end a wire on the pin instead. A pin landing on a wire end or another pin connects to it.

`addWire` options:

- `from`, `to` – a pin (`'R1.2'`, `{ part: 'R1', pin: '2' }`, or a pin object from `getPart`) or a point (`[x, y]` or `{ x, y }`). A point in the middle of an existing wire splits it, making a T junction; a point on a wire end or bend joins there.
- `via` – points the wire passes through, in order.
- `route` – corners between points: `'auto'` (the longer leg first, as the wire tool does), `'hv'` (horizontal first) or `'vh'` (vertical first).
- `snap` – default `true`: points are moved to the grid (with a warning).

It returns `{ from, to, points, net, junctions, crossings, warnings }`: `net` is the net the wire is now on, with its pins; `junctions` are points where three or more wires now meet along it, including existing wire ends that land on the new wire, which are joined too. `crossings` are wires it crosses, which stay unconnected, as on any schematic. `warnings` flag a wire that runs over a pin without connecting to it, or along an existing wire.

Numbered net names (`1`, `2`, …) are given out afresh each time the netlist is generated, so read them from the latest `getConnectivity()` or `getPart()` rather than keeping them. Name a net with a flag to keep its name fixed.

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
│   │   ├── ResultsPanel.js   # docked, closed or in its own window
│   │   ├── SchematicExporter.js  # PNG/PDF of the schematic
│   │   ├── parts/            # JLCPCB part matching, Parts window and BOM
│   │   ├── AutomationApi.js  # window.spicepad scripting API
│   │   └── SchematicApi.js   # its part/wire/connectivity calls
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
