# EasyView5000 - Browser-Based G-code Viewer and Simulator

![Status: beta](https://img.shields.io/badge/status-beta-orange.svg)
![Part of: EasyCAM5000](https://img.shields.io/badge/suite-EasyCAM5000-blue.svg)
![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)

EasyView5000 opens G-code programs and plays them back the way a control runs them: every rapid, feed, arc and canned cycle in a 3D view, timed with acceleration, with the stock cut by each tool as it moves. It runs entirely in your browser - no installation, no accounts, no cloud processing. Your files never leave your machine.

**[→ Open the viewer ←](https://cam.eltryus.design/easyview5000/)**

Part of the **[EasyCAM5000 suite](../README.md)** - the motion model, the G-code reader and licensing live there. Making the programs? That's **[EasyTrace5000](../easytrace5000/README.md)** for PCBs and **[EasyShape5000](../easyshape5000/README.md)** for general CNC routing.

---

## How it works

1. **Open** - drop G-code files, or a zip of them, anywhere on the page, use Open G-code, or paste a program: Ctrl+V anywhere outside a text field, or Paste G-code (in the Actions menu, and on the empty view) where there is no keyboard. Every file of a drop is listed under Files and one is open at a time; a new drop or paste replaces the list.
2. **Read** - the program runs as a control runs it: units, absolute and incremental moves, work offsets and shifts resolve into one millimetre frame, and canned cycles expand into their moves.
3. **Context** - what a program cannot say for itself comes from outside: each tool's shape, the stock, the rotary setup and the machine's motion limits. Each value shows where it came from - your edit, a job note in the file, a tool comment, a guess, a fit to its motion, or the default - and each can be changed.
4. **Play** - the playback bar runs the program at the speed chosen, the 3D view draws the moves by type, and the program lines follow the current move. Selecting a line or a move goes to the start of its command.
5. **Cut** - the stock, a block or a rotary blank, is carved by each tool along the path, shown solid or see-through, plain or as a material. The moves still to run stay visible over a solid stock.

## Reading programs

* **Motion** - G0 to G3, helical arcs in all three planes (G17 to G19) with I/J/K or R centres, G4 dwells, G93/G94/G95 feed modes.
* **Frames** - G20/G21, G90/G91 and G90.1/G91.1, the G54 to G59.3 work offsets, G52 and G92 shifts, G53, G28 and G30 machine moves.
* **Cycles** - G73, G74, G81 to G86 and G89 with G98/G99, expanded into their moves; G87 and G88 approximated.
* **Spindle, tools and coolant** - S, M3/M4/M5, T with or without M6, M7/M8/M9.
* **4th axis** - an A or B word in degrees or in millimetres of arc, or an axis replacement where Y carries the arc.
* **Not run** - probing moves are drawn, not probed; splines run straight to their end; cutter compensation, subprograms and macros are reported, not run. Each warning counts its lines and names the first.

Programs exported from EasyTrace5000 and EasyShape5000 with **Verbose comments** carry job notes - `(easycam ...)` lines with each tool's geometry, the stock or rotary setup, and each operation's tool - so they open with nothing to fill in. With plain comments, the header still names each operation's tool number and diameter, and the viewer reads those. Other programs get their tools from comments where a post writes them (a tool number with `D=` or `Dia`, or a diameter next to the tool change), and from the Tool Details table otherwise. A program that never changes tools while its operation notes name several draws each operation with its own tool, and says so in the warnings.

## Simulation

* **Timing** - a block planner in the manner of Grbl's, with the acceleration, junction deviation and look-ahead from Machine Settings: run time and playback follow what the machine does, not the feed alone.
* **Stock** - a grid of cells over a block under a flat program, of radii round the axis under a rotary one. Stock Detail sets the cell count, about 2.1, 5.2 or 10.5 million cells, none finer than 10 µm. Straight moves of flat, ball, V-bit and drill tools carve exactly, level or sloped; bull nose and tapered ball tools carve in closely spaced steps. Seeking back restores from checkpoints.
* **Material** - Stock Material shows the stock plain or as PCB, wood or aluminium. PCB draws a 35 µm copper layer over FR-4, so any cut through the copper shows FR-4 at once and copper left where it should be gone stands out. Auto picks PCB for programs EasyTrace5000 wrote.
* **Tools** - flat, ball, bull nose, corn, drill, V-bit and tapered ball, cut from their diameters and angles. Tool Details takes sizes to the micron, so inch tools go in exactly (1/8in = 3.175 mm).

## Interface

* **Program panel** - the Files list, the program's summary (lines, moves, tools, run time, feed and rapid distance), its tools and warnings.
* **Program lines** - page text, so the browser's find (Ctrl+F) reaches them; the current and the selected line are marked. With no program open, the panel says where to paste or drop one.
* **3D view** - moves coloured by type (rapids, feeds, plunges, both arc directions, cycles, machine moves), each switchable in the Visualization panel, with the moves still to run dimmed; under a rotary program the part turns on its axis.
* **Keyboard** - Space plays and pauses, S stops, the arrow keys step, Ctrl and the arrows go to either end; F1 lists every shortcut.

## Custom files

Drop a JSON theme or language pack onto the page to add it. How to write one: [core/CUSTOM.md](../core/CUSTOM.md).

## Debugging

<kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>D</kbd>, or the Verbose Debug toggle in the Visualization panel, turns on verbose logging. In the browser console, `cam` is the app's controller and `cam.session` the open program's simulation.

## Development

App-specific code lives in this directory; the G-code reader, the motion model, the simulation and the playback bar and program listing are shared and sit at the repository root.

```
easyview5000/
├── cam-easyview5000.js   Controller - Files list and paste, simulation session, selection, modals, 3D view
├── ui-core-view.js       UI orchestrator - program and command panels, settings forms, playback bar, tool details
└── index.html            App entry
```

What the viewer takes in, its settings and its 3D layers are declared in `../ui/profile-view.json`. See [ARCHITECTURE.md](../ARCHITECTURE.md) for the full repository layout, local setup and the production build.

## License

AGPL-3.0-or-later. See [`LICENSE`](../LICENSE) and [`NOTICE`](../NOTICE).