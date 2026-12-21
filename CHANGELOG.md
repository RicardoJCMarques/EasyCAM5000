# Changelog

All notable changes to the **EasyCAM5000** project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.7.9] - 2026-12-21

### Added
- **G-code Parser:** A new parser was needed to translate G-Code into movement intent data objects for new/future apps.
- **EasyView5000:** New app, a G-code viewer and simulator. Opens programs from any CAM and plays them back move by move in 3D, timed with the machine's acceleration, with the program lines following playback and the stock carved as each tool cuts. Programs from EasyTrace5000 and EasyShape5000 open with their tools, stock and rotary setup. [README](easyview5000/README.md)
- **g2core and TinyG Posts:** Experimental setups for Synthetos g2core and TinyG (discussion [#33](https://github.com/RicardoJCMarques/EasyCAM5000/issues/33)). Arcs are split into pieces of at most 120°, so a full circle never goes out with its end point, which g2core refuses. Programs restate G91.1, G40, G64 and the work offset before the start block, since M30 does not reset them, and leave out zero dwells and M10/M11. g2core offers its 16-slot tool table for tool length; TinyG takes T1-T31.
- **Zip Import:** Drop or pick `.zip` archives; stored and compressed archives open in the browser. Each file inside loads as if dropped on its own, routed by its extension. macOS metadata and hidden files are skipped; password-protected, unsupported or damaged files are skipped and listed in the log.
- **EasyShape5000 Keyboard Shortcuts** Numbers 1-7 select operation tabs.

### Changed
- **Back-end Cleanup:** = Performance improvements (V-carving is an order of magniture or two faster).
- **Arc Tessellation:** Curves follow a fixed 0.5 µm chord tolerance instead of fixed segment counts. Small circles and arcs carry far fewer points (32 instead of 256 at 0.1 mm radius), so offsets and booleans get lighter at the same accuracy.
- **Tab Placement:** Tabs are more evenly spaced but slide onto the nearest straight segment that holds a whole tab, and several starting positions are tried to put the most tabs on straights.
- **Arc Tessellation:** Post-processors that don't support Arcs have a new input for point density in Machine Settings, in points per mm of arc (default 10, at least 16 per full circle). [#36](https://github.com/RicardoJCMarques/EasyCAM5000/issues/36)
- **3D Colours:** The 3D view reads its colours from the theme and follows theme changes.
- **Onboarding Highlight:** With reduced motion on, the first is statically outlined instead of cycling; otherwise the highlight now fades as intended.
- **Read-Only Fields:** Read-only and locked number fields (laser spot size, setup locks) no longer show step arrows.
- **Job Notes:** With Verbose comments on, exported G-code carries extra job notes: `(easycam ...)` lines with each tool's geometry, the stock or rotary setup, and each operation's feeds, depths and deepest Z, in mm (whatever the program's units). EasyView5000 can also read them back, so the job opens with its tools and stock set up.
- **Arcs:** All arcs follow one rule in one module so everything agrees on full circles and degenerate arcs.
- **Tool Geometry:** Tool types and their sizes are defined once; Tool Details offers every size a type has, and an operation's own angle, tip or corner radius reaches the job notes.
- **Board Cutout Last:** The actual cutout is always the last cut, grouped by tool or not, and its row stays at the end of the Export Manager. Inside it, holes are cut first in travel order, then outlines from the smallest bounding box to the largest, so no board comes loose with cuts left [#35](https://github.com/RicardoJCMarques/EasyCAM5000/issues/35). A hole that frames another board waits until that board's outline is cut.
- **Drill Points:** A drill that cuts through the stock goes deeper by its point (0.3 × the diameter at 118°). The operation notes the extra depth, and the max-safe-depth warning counts it. Tip Compensation, beside the drill's tool fields and on by default, turns it off for single-tool drilling; a tool with no stored point angle is taken as 118° [#34](https://github.com/RicardoJCMarques/EasyCAM5000/issues/34).
- **Tool Number Limits:** Setups declare the highest tool number the control takes and the highest its tool table holds (`toolNumberMax`, `toolTableMax`). An export past either stops with a message instead of writing a program the control rejects mid-job. (Needed for g2core and TinyG.)

### Fixed
- **Rotated obrounds** Rotated obrounds are now preserved analytically until the last minute. Rotated drill slots are processed correctly as well.
- **EasyShape Wireframe:** Moved, rotated and scaled shapes draw in place in wireframe mode, and outlines keep their width on scaled shapes in every view.
- **Contours Closing on an Arc:** The closing arc survives arc reconstruction, toolpaths and SVG/laser export instead of becoming a straight chord.
- **Arc-Only Loops:** A loop of one or two arcs (a circle split in two) is classified by its true area instead of reading as empty.
- **Gerber Arcs and Slots:** Arc ends inside regions are tagged on the right vertex, and obround macro pads (two circles and a line) import as true slots.
- **Laser Hatch Angle:** Hatch passes start from the configured angle instead of 0°.
- **Laser and Vector Export:** Drill slots and rectangles cut on the line are exported as their outlines.
- **Operation Notes Without Tool Changes:** A program that never changes tools while its operation notes name several draws each operation with its own tool, and warns that the change is made by hand.
- **Arc Edge Cases:** A loop made of one full arc keeps its circle when stitched, and a zero-length arc no longer draws, or sizes bounds, as a full circle.
- **4th Axis Rotation:** Tweaked logic to better handle constrained/unlimited 4th axis turns.

### Known Problems & Limitations
- **Multi-tool drilling** Drill bit tip angle compensation is always applied to tools that have pointAngle set with no way to disable.
- **Laser Drill Geometry** Arcs/circles in drill geometry are exporting tessellated - still usable just larger files.
- **2D Previews on Edge:** Some 2D preview geometry may render with artifacts in Edge. 3D and Chrome don't seem to be affected. (Firefox remains my recommendation.)
- **Mold Mode:** The inversion on 3D flat reliefs is sort of working but not in a usable way yet.
- **Gerber Packs:** Files route by extension, so a KiCad pack (zipped or as a folder) turns every `.gbr` layer, including mask, silkscreen, paste and edge cuts, into an isolation operation, and Protel solder mask (`.gts`/`.gbs`) loads as stencil.
- **Roland Max Feed:** The Max Feed field stays editable on Roland setups, but output is clamped to the selected model's limit.


## [1.7.0] - 2026-11-10

### Added
- **i18n Translations:** i18n sub-systems have been added which allow for UI text to be replaced. Console messages for debugging remains English only.
- **i18n Comparator:** Small tool has been added to help with fixing existing language packs and making new ones. [Comparator's README](language/comparator/README.md)
- **Custom Files:** It is now possible to drag'n'drop custom json files that can affect different systems. Custom Themes, Language packs, Machine Setups, Laser Profiles and Tool Libraries. [#28](https://github.com/RicardoJCMarques/EasyCAM5000/issues/28) Read more at [here](core/CUSTOM.md). Other means of adding custom files are planned.
- **High-Contrast Themes:** New Themes were added to help satisfy WCAG 2.1 - 1.4.3 & 1.4.11. Plus a few more accessibility tweaks.
- **Verbose Comments:** During export a new toggle allows adding some operational parameters to the header comments so they are easily readable in "old" job files.
- **Rotation Cues:** A cube/cylinder helps keep track of orientation in space wherever the camera may be pointing. Plus some extra arrows for transform cues.
- **Chuck/Tail Models:** The new models appear on rotary operations and help understanding machine vs object orientation.

### Changed
- **Rotary Scene:** Complete rework of the 4th axis interface with more predictable/familiar transforms instead of obscure automated selectors.
- **Post-Processors:** They were split into main logic and controller/machine setup jsons. Logic files expand a base logic module with a handful of overrides while setups hold config flags and can be replaced on the fly.
- **Welcome Modal:** Tweaks to fit Language and Theme selectors plus other custom file warnings.
- **Multi-tool Drilling:** Stages needed a few tweaks. Probably not finished yet.

### Fixed
- **V-Carve Mirror:** Bottomed out regions show up with mirroring on now.

### Known Problems
- **2D Previews on Edge:** Some 2D preview geometry may render with artifacts in Edge. 3D and Chrome don't seem to be affected. (Firefox remains my recommendation.)
- **Mold Mode:** The inversion on 3D flat reliefs is sort of working but not in a usable way yet.
- **Reordering CNC Jobs:** Export Modal rework broke it so they are always set in the default order unless grouping by tool is selected (minimize tool changes).


## [1.6.2] - 2026-10-10

### Added
- **.zip storage:** Generic storage allows bundling multiple files. Reading/decompressing/compressing isn't viable. [#11](https://github.com/RicardoJCMarques/EasyCAM5000/discussions/11)
- **+1 STL Shapes:** When a file has more than one mesh, each will generate it's own geometry object. Generating multiple 3D operation bucket isn't recommended as previews will overlap.
- **New Sponsor:** Added banners + hyperlinks to [Fab Academy @ Fab Lab Benfica](https://fablabbenfica.pt/fabacademyLisboa/).

### Changed
- **Copper Removal:** Basic simulation of material removal was extended to Copper Clearing operations.
- **Export flow:** Export modal and back-end logic were tweaked to be more predictable.
- **3D Rendering:** 3D pipeline was made more resilient while attempting to debug a WebGPU crash that turned out was Firefox Dev + Three.js specific. (Fixed by 158.0b3)
- **Stock Margin/Origin:** Stock handling was tweaked/improved in preparation for future material removal simulation.
- **RML Post-processor:** Big refactor of the main logic (remove machine step quantization), needs more testing in all Roland models.
- **Bounding Boxes:** Unified primitive bb math code.
- **Config.js** Audit and clean-up of unused/useless keys.
- Minor tweaks and clean-up around the code.

### Fixed
- **2D Rendering:** It was being sneaky and staying active even while 3D rendering was happening in the forefront.
- **Multi-Tool Drilling:** Drill/slot operations UI was reworked to fix tool number export order and other minor issues.
- **Doc Figures:** A bug made most shapes inside embedded figures disappear. All should render as expected.
- **Hatch Pattern:** The zig-zag order wasn't zig-zagging.
- **Laser PNG:** PNG export in the laser pipeline is working again.
- **Hide Welcome** The toggle wasn't saving between sessions.

### Known Problems
- **V-Carve Mirror:** Flatzones are getting discarded when mirroring is active, both cancel out the bug (180º flip).
- **Mold Mode:** The inversion on 3D flat reliefs is sort of working but not in a usable way yet.
- **Reordering CNC Jobs:** Export Modal rework broke it so they are always set in the default order unless grouping by tool is selected (minimize tool changes).


## [1.6.1] - 2026-09-11

### Added
- **Copper Holes:** A hidden operation adds holes/slots to 3d rendered copper geometry on drill toolpath generation. Especially useful for oversized tools that eat away copper pads.
- **EasyShape5000 Accessibility:** Initial draft ARIA implementation and keyboard navigation rework on EasyShape5000.
- **Stock Margin:** New parameter for stock auto-fit that leaves a space around the bounding box. (May be expanded to automatic cutouts, maybe...)

### Changed
- **Documentation:** Updated a bit to account for all the recent additions like 3D operations.
- **Keybard Shortcuts:** Upgraded keyboard shortcut handling between apps.
- **Loading Apps:** Tweaks to improve loading speed and transitions, for example moving from 2D to 3D rendering.
- **Laser Profiles .json:** Move towards custom Laser machine profiles.
- **GitHub Stuff:** Reworked READMEs and TEMPLATES.
- **ToolChanging Tweaks:** Minor rework of the back-end logic. Shouldn't break anything.

### Fixed
- **Pocket Nesting:** Hole/Island detection toggle wasn't getting enforced in Pockets so only the outer shell polygon was processed.
- **3D Rendering + Transforms:** 3D rendering plays nicer with transforms now.
- **2D Laser in 3D:** 3D Renderer deals with laser geometry better.

### Known Problems
- **2D Stock Margin:** 2D rendering doesn't know how to deal with stock margin.
- **Mold Mode:** The inversion on 3D flat reliefs is sort of working but not in a usable way yet.


## [1.6.0] - 2026-09-02

### Added
- **Hybrid Laser Pipeline:** The Fiber laser pipeline has been unlocked - copper isolation/clearing operations show laser parameters, drill/cutout show cnc parameters on the same job.
- **3D Toolpath Preview:** Calculating toolpaths was spun-off the export modal into it's own phase/node that triggers the 3d rendering frustum. Changing between rendering system is possible (Icon or F2).
- **CNC Stencils:** The stencil operation can generate g-code now for those aiming to mill their stencil stock. [#18](https://github.com/RicardoJCMarques/EasyCAM5000/discussions/18)
- **Rounded Stencils:** Corner radius was added as a parameter for SVG stencil geometry so that it's easier to cut on vinyl/drag knife plotters.
- **Internal Offset Optimizations:** Added a first draft of allowing all internal offsets to link directly and bypass retract/rapid/plunge movements. (Holes/nesting not yet supported.)

### Changed
- **Line Numbers:** Instead of being locked by the post-processor, all programs can carry line numbers now (selectable from Machine Settings). Post-processors can set different defaults. 

### Fixed
- **Rotary Coordinates:** 4th Axis geometry is now rendering properly centered on the set axis, touching the origin point in a predictable way.
- **Profile Nesting:** Hole/island detection in EasyShape5000 was ignoring the toggle during geometry generation.
- **SVG Parsing:** A full circle syntax wasn't getting recognized and could cause problems in drill operations.
- **Parameter Structure:** Parameters are a bit less of a mess, improved hierarchy and styling.
- **Theme System:** Color management wasn't working properly in the 3D rendering frustum.
- **V-Carving:** Small disconnect between parameters and geometry.

### Known Problems
- **2D Laser in 3D:** 3D Renderer doesn't know how to draw laser geometry.
- **3D Rendering + Transforms:** 3D Renderer doesn't like mirror/rotation, gcode should be fine.
- **Mold Mode:** The inversion on 3D flat reliefs is sort of working but not in a usable way yet.


## [1.5.0] - 2026-08-24

### Added
- **Tool Changing:** An initial draft that allows tool changing commands to be exported inside gcode programs was added throughout but it may have broken stuff. [#25](https://github.com/RicardoJCMarques/EasyCAM5000/issues/25) [#27](https://github.com/RicardoJCMarques/EasyCAM5000/issues/27)
- **WinPC-NC Post:** A VERY experimental post-processor draft for WinPC-NC variants controllers has been added. Proceed with extreme caution.

### Changed
- **Tool Assignment:** Because of tool changing logic, assigning a single tool (or none) may look different.
- **3D Toolpath Preview:** Toolpath previews have been temporarily disabled until they fit better in the work-flow.

### Fixed
- **V-Carving Operation:** Geometry generation and toolpath planning were greatly improved. Generation time is an order of magnitude faster. [#26](https://github.com/RicardoJCMarques/EasyCAM5000/issues/26)
- **User Parameters:** Small bugs were causing big problems in EasyShape5000.
- **Tooltip Inconsistencies:** Plus initial steps for multi-lingual.
- **Theme Inconsistencies:** Plus initial steps for custom themes.

### Known Problems
- **Drill Size:** False alarms are triggering warnings that tool is too big to mill when it's not.
- **Circle Stay-down:** Stay-down optimizations for full circles seems to be broken. May be related to rotate optimizations.
- **Mold Mode:** The inversion on 3D flat reliefs is sort of working but not in a usable way yet.


## [1.4.9] - 2026-08-09

### Added
- **3D Operations:** V-Carving and 3D Relief Maps (Flat and Cylindrical) have been added to EasyShape5000. Proceed with some caution.
- **3D Rendering:** 3D Frustrum to preview 3D geometry in all it's splendor. The UI and keyboard shortcuts will be tweaked in the future.
- **Engraving:** Just a simple, lossless, operation to turn svg geometry into toolpaths with EasyShape5000 (no fill option, yet but easy to add if requested as hatching patterns already exist for the laser pipeline).
- **Fanuc Post:** A VERY experimental post-processor draft for Fanuc variants controllers has been added. Proceed with extreme caution.

### Changed
- **EasyCAM5000:** Renaming the main repository as EasyCAM5000, it holds the original [EasyTrace5000](https://cam.eltryus.design/easytrace5000/) and now [EasyShape5000](https://cam.eltryus.design/easyshape5000/). With more to come.
- **3D Previews:** Toolpaths are now getting triggered before the old Calculate Toolpaths button in the export modal. But the new system needs fine tunning and tweaks to the workflow. (4th axis toolpaths are wack.)
- **State Manager:** The Status Log Manager got upgraded to also handle overlay spinner heartbeat messages.
- **Tool Library:** Upgraded with more options for new operations. Initial plumbing to allow custom tool files.

### Fixed
- **Excellon Parsing:** Small tweak for explicit format notation syntax. 
- **Tab Cut Direction:** Fixed tab passes being exported with the opposite cut direction/winding of other passes.
- **Gerber Arcs:** Some implicit arc syntax wasn't getting properly processed. [#24](https://github.com/RicardoJCMarques/EasyCAM5000/issues/24)

### Planned
- **3D Optimizations:** EVERYTHING needs optimization, especially Relief toolpaths. Warning that V-Carve geometry generation is quite slow.
- **Documentation:** Is a bit outdated now and needs a refresh. Especially EasyShape5000 and 3D operations.
- **Invert SVG:** Some fabrication files have the actual traces set as holes. A new flip toggle can be implemented.
- **Non-Conductive Copper:** Extend either isolation or clearing ops to allow for the efficient removal of non conductive copper up the cutout edge.

### Known Problems
- **Circle Stay-down:** Stay-down optimizations for full circles seems to be broken. May be related to rotate optimizations.
- **Mold Mode:** The inversion on 3D flat reliefs is sort of working but not in a usable way yet.
- **Themes & Colors:** Most transparency was removed from all rendering layers which caused colors to shift. Some things may look a bit off in the near future. Some changes have already been implemented to fix consistency between EasyTrace5000 and EasyShape5000.


## [1.4.2] - 2026-07-01

### Fixed
- **Tabs Are Back:** Tab toolpaths are correctly lifted/plunged again. Distribution still not great.
- **Tabs Width:** Tab physical length parameter is extended by tool diameter.
- **Absolute Z0:** EasyShape5000's toggle for Z0 on top or bottom of stock sets 0 corectly.
- **Doc CSS & SVG Sprite:** Deployment had a few quirks that have been taken care of.
- **ARIA Tags:** Attempt to fix some misplaced/wrong tags.

### Changed
- **Empty Buckets:** After offset and preview objects are deleted from a bucket, the bucket is also deleted automatically.
- **More EasyShape5000:** Propagated more references, started updating README for EasyCAM5000 renaming.

### Known Problems
- **Themes & Colors:** Most transparency was removed from all rendering layers which caused colors to shift. Some things may look a bit off in the near future.


## [1.4.1] - 2026-06-28

### Added
- **EasyShape5000 Example:** Included a temporary flat-pack coffee table example file.
- **404 page:** Because why not.

### Fixed
- **Toolpath Planning:** Complete rework of the optimization layer - EasyShape5000 highlighted too many problems in the old optimizations.
- **Symmetric Arc Beziers:** All translated symmetric arc Bezier curves now have proper center and edge points, everything lines up correctly.
- **SVG Parser:** Won't spitout svg's without size/unit attributes anymore, they'll fall through to defaults.

### Changed
- **SEO Stuff:** Trying to put the Optimization in SEO.
- **Propagate EasyShape5000:** Readying a transition to EasyCAM5000.

### Known Problems
- **Tabs Don't work:** Something is causing tabs to not be generated. Possibly just a wiring issue, TBD.
- **Themes & Colors:** Most transparency was removed from all rendering layers which caused colors to shift. Some things may look a bit off in the near future.


## [1.4.0] - 2026-06-22

### Added
- **EasyShape5000 Launch:** [Initial TEST release of EasyTrace5000's 2.5-3D CNC Routing sister app.](https://cam.eltryus.design/easyshape5000/) Same foundational systems but with it's own dedicated UI and operations.
- **Generation Feedback:** The spinner overlay now gives feedback on pass number so ongoing operations are more clearly either doing work or have indeed crashed.
- **Helper Button:** New explicit button next to the theme button that opens the F1 Helper Modal.

### Fixed
- **Improved Bezier Plotting:** Some CAD programs lazily export regular arcs and linear segments as beziers; sometimes these can be infered back instead of getting automatically tessellated (better quality offsets).
- **Add OP Files:** The + buttons to manually add files, through the file explorer, to individual operation are working again. [#19](https://github.com/RicardoJCMarques/EasyCAM5000/issues/19)
- **Laser Drilling:** Geometry is now correctly offset instead of generating a laser dot sized circle. [#20](https://github.com/RicardoJCMarques/EasyCAM5000/issues/20)

### Changed
- **Huge Backend Refactor:** With EasyShape5000 sharing most foundational sub-systems, it was necessary to split unique code blocks from all the shared ones. There shouldn't be any major changes to UI flow in EasyTrace5000. Included some explicit UI warnings.
 **Coordinate Rework:** Coordinates and transforms are now stored in matrices and there's a new scene manager (mostly because of EasyShape5000).
 **Transform Inputs:** Rotation and Scale (EasyShape5000) are now absolute and will always and explicitly show the value from default instead of being relative and reset to 0 on Apply.
 - **SVG Icons:** All icons have been extracted and now live as individual .svg files that are bundled into a sprite with the [build-sprite.js](https://github.com/RicardoJCMarques/EasyCAM5000/blob/main/.github/scripts/build-sprite.js) script.
- **Clipper2 WASM Test Page:** Spun off the test page developed during initial testing of the WASM version of Clipper2. It's now a split repo at [Clipper2-WASM-Example](https://github.com/RicardoJCMarques/Clipper2-WASM-Example).

### Known Problems
- **No Examples in EasyShape5000:** I can't include the examples I've been using because of licensing stuff I don't feel like dealing with right now lol. I'll add something later.
- **"Toolpath Optimizations":** Some optimizations that made sense in EasyTrace5000 are quite awful in EasyShape5000. To be reviewed ASAP.
- **Themes & Colors:** Most transparency was removed from all rendering layers which caused colors to shift. Some things may look a bit off in the near future.
- **Symmetric Arc Beziers:** Some centers seem to be snapping to a grid with less precision than they need (possibly not enough decimal points) which can distort small arcs in EasyTrace5000 (previously these arcs were just tessellated).


## [1.3.3] - 2026-05-15

### Fixed
- **Overwriting Geometry:** If Offset/Preview geometry objects exist, they are now replaced when new objects are created with different parameters. [#17](https://github.com/RicardoJCMarques/EasyCAM5000/issues/17)
- **Operation Warnings:** Some warnings wouldn't reset and could stack on themselves inside the parameter panel.

### Added
- **Op Keyboard Shortcuts:** Pressing 1-5 will select/cycle through existing geometry objects in each Operation. 1 for Isolation, etc.
- **Copy To Clipboard:** New button to copy the g-code inside the preview text-box to make copy-pasting easier.

### Changed
- **Operation Orchestration:** Some logic that was inside Controller and UI modules was transfered into the Core and Operation Handlers.
- **Export And Preview:** G-code/graphics export logic and preview generation was also moved from UI modules into the Core.
- **Small Cleanup:** Removed some old dead code and tweaked some inefficiencies.


## [1.3.2] - 2026-05-01

### Fixed
- **Geometry Transforms:** Rotation and mirroring won't break arc winding any more. [#15](https://github.com/RicardoJCMarques/EasyCAM5000/issues/15)
- **Drill Macros:** Hole and slot macros for drill operations are now mirroring agnostic and are hardcoded climb milling.
- **Tab Generation:** Was reinforced to handle mirroring without breaking arc winding for toolpaths at tab depth.
- **Visualization State:** Layer visibility is more persistant and won't reset/desync when geometry changes happen. [#14](https://github.com/RicardoJCMarques/EasyCAM5000/issues/14)
- **File Parsing:** Leading and Trailing zeros are recognized and handled correctly now. Arcs that share a center, winding and touch will be merged too.
- **Gerber Parsing:** Oval/Obround and other complex flashed pad macro shapes are properly processed. [#16](https://github.com/RicardoJCMarques/EasyCAM5000/issues/16)
- **Excellon Parsing:** More encoding formats are now supported.
- **Arc Rendering:** Small improvements during debug states.

### Added
- **Temp Offset Polygons:** A dedicated toggle was added to the advanced debug viz tools to see intermediary offset path polygons

### Known Bugs
- **Arc-Reconstruction:** Arc-Arc interactions, especially tangencial connections have 2-3x points fighting to keep z-height metadata in overlapping collisions. A small linear segment covers the gap that belongs to one of the arcs. When losing point remapping works, tangential circle joint should be removed.


## [1.3.1] - 2026-04-22

### Fixed
- **Arc Offsetting:** Source geometry that includes paths with arcs is now run through the main offset path instead of the minimalist analytic algorithm meant for straight segment paths only.
- **Unit Parsing:** New single-source of truth for project unit management and metric conversions.
- **SVG Arc Parsing:** SVG arc-winding direction setting during parsing.
- **SVG Nested Parsing:** SVG hole and complex nested path parsing.
- **Source Oversimplification:** Lowered source pre-processing Douglas-Peucker aggressiveness in some edge cases.
- **Overlapped Arc Points:** Arc-reconstruction can now recover arc start/end-points that lack metadata because they are shared with other geometry.
- **Clearing Operations:** Now work with more complex geometry with arcs. Needs more testing.

### Added
- **Skipped Warnings:** If all geometry is skipped in an operation (like through-hole stencils) a notice will inform that the operation ran as expected but created no geometry.
- **More Pre-processed Debug Viz:** Extended temporary offset polygons to also show up during Pre-Processed geometry viewing. May warrant it's own toggle in the future.


## [1.3.0] - 2026-04-12

### Changed
- **Operation Orchestration:** Large refactor of the core and controller files, split operation handlers allow easier additions and maintenance in the future.
- **NavTree Operations:** They are no longer collapsible. Instead, clicking on them triggers the file explorer to allow adding source geometry faster.

### Fixed
- **Default Dwell:** Base processor was scaling x1000 miliseconds values that were meant to be seconds. Now post-processors that need miliseconds do the overwritting.
- **Typos in Config.js:** Small typos causing big problems.


## [1.2.1] - 2026-04-06

### Fixed
- **Laser SVG Ordering:** Laser will move away from all source geometry to protect it from heat build-up.
- **Arc-Reconstruction:** Removed a silent error, fixed the underlying problem.
- **Gerber Comments:** Will now be ignored, as they should've been.


## [1.2.0] - 2026-04-05

### Added
- **Laser Control Profiles:** Since controller programs can be very picky with how the geometry is interpreted the new system can help diferentiate which parameters apply to what files.

### Fixed
- **Laser SVG Export:** Previous attempts at managing heat build-up broke most functionality unrelated to concentric offset strategy.
- **Reworked Config.js:** Preset values are now split into constants that are frozen and defaults that the tool can overwrite.
- **Canned Drill Cycles:** Updated UI and internal logic, needs further testing but G-codes are now exported "correctly".

### Changed
- **Tool Library:** Now the module only looks for tools.json, both externally during development and internally after building.


## [1.1.3] - 2026-03-30

### Added
- **SVG Drill Operation Logic:** Hole and slot shaped geometries can now be used to trigger Drill op macros. Round and obround shapes can be converted, others are ignored with a warning.
- **Multiple Individual Boards:** Cutout operations can now handle files with more than 1 polygon, including nested hole/islands (even from flat gerbers).
- **Open Cutout Polygon:** If a cutout path isn't closed and can't be closed just by the main stitching algorithm, a new screen let's the user try to close it with higher tolerances.
- **Warning Modal:** Can query the user about geometry choices (currently) that need to be made instead of automatically assuming anything.
- **Source Geometry Stats:** Can help understand changes requested by automatic checks in certain operations (like converting circles and obrounds in svg's).

### Fixed
- **Rotation + Viewport Culling:** Geometry will stop disappearing near the edges of the canvas viewport when rotation is applied. It was only taking mirroring into account.
- **ZoomToFit Improvements:** Now also accounts for rotation and also ignores the rulers dimensions when placing the board.
- **Webkit Export Safeguard:** Added a time delay between files to try and avoid triggering what should be "download spam" protections in Safari when exporting multiple files in very close succession.
- **Promote All Full Circles To Primitives:** An edge case could cause some reconstructed full arcs to be assumed as paths instead of circles. (Needs a thorough review.)

### Changed
- **Operation Export Order:** Reordered operations in the internal export logic. UI flow can also lock reordering when it's irrelevant, like for Laser pipeline.
- **Post-Processor Extensions:** The file name text-box in the Export Modal will show the correct file type connected to the selected post-processor.


## [1.1.2] - 2026-03-20

### Fixed
- **Offset Laser SVG Reordering:** The old "optimized" grouping was causing localized heat build-up and scorching. Each pass should finish before the next and starting from the smallest geometry.
- **Allow Drill Milling Of Undersized Tool With Plunge Entry:** The hole diameter minus tool size vs tolerance logic was only meant for helixes to avoid too deep and tight awkward helix commands.
- **Single File Export Toggle:** Implementation wasn't consistent with other modal toggles and could cause detection problems in stricter browsers.
- **Operational Parameter Checkbox Tooltips:** They weren't getting properly attached and the are now.

### Added
- **Soldermask Stencil Operation:** New operation that can read regular gerbers and soldermask layers, options to ignore regions, flashes with holes and include extra registration holes.
- **Soldermask Stencil Example:** SMD example now includes the .gbr file representing the soldermask stencil layer to be used to test the new Stencil Operation workflow.
- **Offset Laser SVG Order Flip Toggle:** This toggle can flip the order in which geometry is put into the svg in case a software starts processing from the wrong side.
- **Offset Laser SVG Unique Colors Per Layer Toggle:** This toggle can enforce individual colors per layer for softwares that process groups from it.

### Changed
- **Hid Number Of Passes/Offset In Drill Operations:** It's now automatically calculated to clear all the geometry and avoid risky central cores that can break end-mills once they get loose.
- **Hardcoded Drill Mill Stepover:** Since it's hidden from users now, it loads a more conservative 40% from config.js.
- **Single File Export Default:** Export Manager Modal now has single file export turned off by default, for safety.
- **New User Hint Animation:** Instead of holding static with 1 source geometry node highlight will now pulse every few seconds.


## [1.1.1] - 2026-03-17

### Added
- **UCCNC Post-Processor:** Extends standard grbl with canned drill cycles, draft tool changing logic, including tool length compensation.
- **More Split File Options:** Upgraded (and fixed) UI and logic to better support spliting operations into individual files and also spit drill files by hole/tool diameter.

### Fixed
- **Only Drill Pecks:** Drill Milling toggle Off state wasn't propagating correctly. Will now allow regular pecks.


## [1.1.0] - 2026-03-16

### Notice
- **Offset Strategy Within Laser Pipeline Has Been Confirmed As Working. Bumping To v1.1.0** Needs more testing until it's considered stable.

### Added
- **Makera Post-Processor:** Equivalent to standard grbl but with M6 T1 preamble. Contains draft tool-changing logic.
- **Heat Buildup Mitigation:** Initial draft of algorithm for geometry reordering and shuffling to minimize laser focusing too much in small localized areas.

### Fixed
- **Copper Pour Regions:** KiCAD and Fusion/Eagle copper pours should now interact correctly with all geometry. (EasyEDA pours TBD.)
- **Export G-code In Inches:** If a user selects G20 in the UI, the output files are scaled correctly to match now.
- **SVG Parsing:** Module now understands that l and m mean relative coordinates while L and M mean absolute coordinates. Plus extra improvements.
- **Gerber Parsing:** Module propagates geometry units and scale more thoroughly.
- **Minor Optimizations**

### Changed
- **Post-Processor Refactor:** Post-processor modules are not self-contained. They now store relevant defaults, profiles and everything they need so adding and managing modules gets more predictable.
- **Partial Cleanup Of Config.js**

### Deprecated
- **utils/unit-converter.js:** Was mostly useless so code was updated to remove it completely.

- **Known Bugs:** Canvas viewport culling doesn't update correctly when board is rotated. No logic to close opened cutout polygons.


## [1.0.9] - 2026-03-11

### Fixed
- **Winding Enforcement:** Winding is now set at the source to avoid having to check and fix it everywhere else.
- **Further Optimizations:** Removed useless winding checks and enforcements through-out.

### Changed
- **Spun Off Analytic Offsetting:** Analytic offsets has been stripped into a geometry-analytic and geometry-utils-math modules. Build.js ignores them during deployment.
- **Optimized Laser SVG File Size:** Moved to relative commands and stripped unnecessary leading and trailing 0's.

- **Known Bugs:** Some KiCAD copper pour regions aren't interacting with other geometry as expected.


## [1.0.8] - 2026-03-07

### Notice
- **Changes to the offset pipeline made everything slightly more accurate but slower, optimization to come**

### Added
- **Copper Pour Regions:** KiCAD and Fusion Copper Pour regions are now correctly parsed, plotted and processed in Copper Isolation Operations (Copper Clear works but is even slower).
- **New Tiny/Noisy/Collapsed Arc Safeguards:** More protections against small arcs with a tendency to collapse on themselves, plus less random unnecessarily small arcs.

### Fixed
- **Arc Definitions in Laser SVGs:** Offset Strategy Arcs in exported Laser SVGs will come out right now.
- **Clipper Wrapper and Arc Reconstruction Optimizations:** Older modules - newish logic.

### Changed
- **Removed Analytic Offsets:** Analytic offsets will be developed independently from the live tool. Clipper2 deals better with self-intersection artifacts, for now.
- **Another Attempt At SEO**


## [1.0.7] - 2026-03-02

### Added
- **1st Draft of Laser Pipeline:** All Laser operations are now available for testing. The automated Hybrid (Laser+CNC) pipeline is locked (or just not finished yet depending on how you look at it).
- **Source file Highlight:** Added small onboarding highlight animation on a timer to guide new users into triggering the workflow UI changes.

### Fixed
- **Boolean Add/Diff Arc Data Flaws:** Arc data should now be more consistently passed through Clipper2 Wrapper functions.

### Changed
- **Moved EasyTrace5000 out of Root:** Now the application itself is accessible through the [easytrace5000/](https://cam.eltryus.design/easytrace5000/) folder to try and appease crawler bots and get the subdomain listed again.
- **File Extensions are set automatically:** The User only needs to input the file name and the pipeline handles the file extensions.


## [1.0.6] - 2026-02-12

### Fixed
- **Full Refactor of Roland PostProcessor:** Complete rework of the RML-1 post-processor module. Should now have all required nuance to work with common Roland desktop CNCs.


## [1.0.5] - 2026-02-03

### Added
- **Accessibility Documentation:** Included a [new script](.github/scripts/sync-accessibility.js) that generates doc/accessibility.html from doc/ACCESSIBILITY.md
- **Narrow Screen Warnings:** Added @media triggered nag messages to the Welcome, Quickstart modals and Workspace about narrow screens breaking the UI.

### Fixed
- **Enforced Climb Cutting:** Mirroring addition broke cutting direction enforcement, now there's a single enforcement point before toolpath translation.
- **Improved Documentation:** Changed hierarchy to include a doc/ folder with other content articles inside of it, reworked CSS for consistency across all pages.
- **Improved Theme Loading:** Added a [new script](.github/scripts/sync-theme.js) to sync dark theme to theme.css and made both theme .jsons lazy load only when necessary.
- **Improved Responsive CSS:** Reworked tool and documentation responsive CSS for very small screens to handle mobile browser safety margins better.

### Removed
- **Nav-tree Object Tooltip:** It was inconsistent and mostly useless. May try to add object statistics another way in the future.

### Changed
- **Small README Re-write**
- **Minor SEO Updates**


## [1.0.4] - 2026-01-27

### Added
- **Reworked Tool Loading Logic:** Complete re-writting of js module loading and initialization logic (cut load times by 50-90%).
- **New Node Build.js Optimizer:** Further expands css, json and js loading to optimize the deployed files that reach web users.
- **Fixed Modal Flexibility:** All UI elements should now be fully usable on smaller screens, even **landscape** smarphones.
- **Couple More SEO Changes**


## [1.0.3] - 2026-01-25

### Added
- **Added Help Modal:** Pressing F1 or clicking the link in the Welcome modal opens the Help modal with starter tips and keyboard shortcuts/navigation.
- **Better ARIA Tags:** Improved Accessible Rich Internet Applications tags related to geometry object hierarchy and interaction.
- **Upgraded Gerber Parsing:** The Gerber Parsing Module can now handle more MACRO commands.
- **Improved HTML:** Fixed index.html following [W3's Validator](https://validator.w3.org/).
- **More SEO Changes**


## [1.0.2] - 2026-01-22

### Added
- **Improved UI Responsivenes:** Made the UI values more flexible. Workspace should be more usable even with smaller screens. (Not aiming at narrow smartphones, yet)
- **Fixed Marlin Post-processor:** Marlin has been flagged as Not supporting modal commands.
- **Added ARIA Tags:** Initial implementation of Accessible Rich Internet Applications tag management.
- **Fixed/Expanded Keyboard Shortcuts/Navigation:** See [Accessibility Documentation](easytrace5000/doc/ACCESSIBILITY.md) for more details. (And more recently added for [EasyShape5000](easyshape5000/doc/ACCESSIBILITY.md)).
- **Added Favicons**
- **SEO Changes**


## [1.0.1] - 2026-01-16

### Added
- **Mirroring:** Added support for Horizontal (X) and Vertical (Y) board mirroring. Toggles under board rotation inside the Board Placement section.
- **Coordinate System:** Upgraded the transformation engine to support complex combinations of rotation and mirroring.


## [1.0.0] - 2026-01-12

### Initial Release
- **Core:** Fully functional CAM processor with support for Gerber (RS-274X), Excellon, and SVG files.
- **UI:** Responsive, browser-based workspace (Vanilla JS) with Dark/Light themes.
- **Geometry:** Integrated Clipper2 WASM engine for polygon offsetting and boolean operations.
- **Workflow:**
    - Isolation Routing (External offsets).
    - Copper Clearing (Pocketing).
    - Smart Drilling (Peck/Mill/Slot detection).
    - Board Cutout (Tab generation).
- **Visualization:** Custom 2D Canvas renderer with support for tens of thousands of primitives.
- **Export:** G-code generation for GRBL, Marlin, and experimental support for LinuxCNC/Mach3.