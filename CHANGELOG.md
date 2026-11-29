KnGmapClusterer Changelog
==========

5.1.2 (2026-11-29):
----------------------------
* Fixed: direction arrows of KnRouteLayer off the line by steps of several pixels at high zoom (18 to 20) on macOS (Safari, Chromium / Brave: Metal backend), the shader compiler reassociated the high / low sum of the projection, rounded to float32 (up to 12 px at zoom 20)
* Fixed: markers trembling when panning the map on macOS (same cause, 0.7 px at zoom 16)
* Fixed: precision on the copies of the world near the antimeridian (180° meridian) at high zoom, on every GPU: the offset of the copy was added after the subtraction of the view center, rounded to float32 (up to 16 px at zoom 20), the center of each copy is now shifted on the CPU in double
* Fixed: KnRouteLayer arrows doubling then moving back during the zoom animation: arrows at the multiples of the spacing of the distance from the start, measured on the full route (not on the simplified line), the arrows of a zoom are kept at the next one and none moves, no more rebuild on every frame of the animation
* KnRouteLayer: arrows.spacing is now the minimum distance between two arrows: set at each whole zoom level, the gap goes from spacing to 2 x spacing px between two levels (was the exact distance at every zoom)
* Fixed: fullscreen (control of Google Maps): the WebGL canvas kept the size and center of the map div in the page, the info window auto pan too
* Examples: projection precision page (shader projection on the GPU vs double)

5.1.1 (2026-11-28):
----------------------------
* Node.js 22.12+ supported (was 24+)

5.1.0 (2026-11-28):
----------------------------
* KnShapeLayer: circles (radius in meters) and polygons drawn with WebGL2: built in the worker or in slices of 8 ms (no freeze), 4 draw calls whatever the number of shapes, geometry never rebuilt when panning or zooming, hover, labels, nested shapes (the smallest wins the clicks), getAt(), setHidden() (editing with a native google.maps.Polygon / Circle), geometry cached by shape object on reload
* Shape helpers: shapeContains(), shapeBounds(), pointInRing(), circleToRing(), ringArea(), ringSelfIntersects()
* Vue: <KnShapeLayer> component
* KnZoneLayer: the zones are no longer rebuilt on every zoom change
* Examples: shapes (up to 50k shapes, native editing), shapes page in the Vue example

5.0.1 (2026-10-06):
----------------------------
* Tile layers: referrerPolicy option (forced on the tile images, even when the page is in no-referrer)
* Fixed: OSM tiles refused when the page is in no-referrer, the origin is now always sent as Referer (knTiles.osm / osmFr, referrerPolicy: null to keep the page policy)

5.0.0 (2026-10-03):
----------------------------
* Breaking change: full rewrite in strict TypeScript, published on npm (ESM + UMD + types)
* Breaking change: new options and API (see the migration guide in the README)
* WebGL2 rendering on raster maps (no mapId needed): 200k+ markers stay fluid
* Clustering 30 to 40% faster than supercluster 9 (hashed grid index, int32 coordinates), index built in a Web Worker
* add(), remove() and refresh() for a few markers (with or without clustering)
* Dynamic cluster style (closure), declarative aggregates (sum, min, max, avg, countBy), donut clusters
* Pinned markers (never clustered), duplicates spiderfied, browsed in the info window or merged, filters, zoom animations
* Info window styled with CSS (one per map, closed by a click outside), Vue content with the #info slot
* SVG icons builder (knSvg): pins and badges with glyphs
* KnZoneLayer: exact perimeter (concave hull) of groups of points instead of clusters, opened on click, optional clustering inside the opened zone
* KnHeatmapLayer: weighted heatmap (value of each point), GPU accumulation in a float texture, density (sum) or strongest value (max) mode, radius in px or meters
* KnRouteLayer: routes with direction arrows, per segment color, zoom dependent points, statistics
* KnMaps: Google Maps loader and instances manager (reuse), OSM / IGN tile layers, themes, Street View
* staticMapUrl(), KnHtmlMarker, Vue 3 components (kn-gmap-clusterer/vue)
* Fixed: first render with old data when autoCenterZoom = false, nothing drawn when the view did not change on load, markers without id overwriting each other

4.0.2 (2025-03-08):
----------------------------
* Added autoCenterZoom paramater to the load method

4.0.1 (2024-05-03):
----------------------------
* Breaking change: k_data renamed kData
* Miscellaneous fixes and improvements

4.0.0 (2023-12-23):
----------------------------
* Reduced memory footprint
* Miscellaneous fixes and improvements

3.0.0 (2023-03-21):
----------------------------
* Breaking change: KnGmapClusterer need to be instantiated
