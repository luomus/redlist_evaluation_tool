/* global L */

// ─────────────────────────────────────────────────────────────────────────
// Core map initialization and API operations (observation data management)
// Depends on: map-geometry.js, map-utils.js, map-dialogs.js, map-legend.js, map-ui.js
// ─────────────────────────────────────────────────────────────────────────

/**
 * Create a shared Leaflet map and helper objects. Returns an object with
 * `{ map, geometryLayer, stats, updateStatus }`.
 */
window.createSharedMap = function(containerId = 'map', center = [60.1699, 24.9384], zoom = 6) {
    const map = L.map(containerId).setView(center, zoom);

    // Add default basemap (OpenStreetMap)
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        maxZoom: 19
    }).addTo(map);

    const geometryLayer = L.featureGroup().addTo(map);

    function updateObservationWeight(layer) {
        if (!(layer instanceof L.Polyline)) return;
        const bounds = layer.getBounds();
        if (!bounds.isValid()) return;
        const northwest = map.project(bounds.getNorthWest());
        const southeast = map.project(bounds.getSouthEast());
        const size = Math.max(Math.abs(southeast.x - northwest.x), Math.abs(southeast.y - northwest.y));
        const normalWeight = layer instanceof L.Polygon ? 2 : 7;
        const weight = Math.max(normalWeight, 14 - size);
        if (layer.options.weight !== weight) layer.setStyle({ weight });
    }

    geometryLayer.on('layeradd', function(e) {
        updateObservationWeight(e.layer);
    });
    map.on('zoomend', function() {
        geometryLayer.eachLayer(updateObservationWeight);
    });

    // Keep point and line observations above polygons so they remain clickable.
    const polygonPane = map.createPane('observationPolygonPane');
    polygonPane.style.zIndex = 410;
    const linePane = map.createPane('observationLinePane');
    linePane.style.zIndex = 420;
    const pointPane = map.createPane('observationPointPane');
    pointPane.style.zIndex = 430;

    // Expose map and geometry layer globally so other helpers can access them
    window.sharedMap = map;
    window.sharedGeometryLayer = geometryLayer;

    const stats = {
        total: 0,
        skipped: 0
    };

    function updateStatus(msg) {
        const el = document.getElementById('status');
        if (el) el.textContent = msg;
    }

    // Setup multi-feature click handler
    setupMultiFeatureHandler(map, geometryLayer);

    // Setup polygon selector and bulk enable/disable controls
    try { setupPolygonSelector(map, geometryLayer); } catch (e) { console.warn('Polygon selector initialization failed:', e); }

    // Initialize dataset layers mapping and attempt to create the legend control
    window.datasetLayers = window.datasetLayers || {}; // dataset_id -> { group: L.LayerGroup, name, count }
    
    // Initialize biogeographical regions layer asynchronously (see bioregions.js)
    if (typeof window.initializeBioRegionsLayer === 'function') {
        window.initializeBioRegionsLayer().catch(err => {
            console.warn('Biogeographical regions initialization failed:', err);
        });
    }

    // Initialize threatened species evaluation zones layer asynchronously (see threatened_zones.js)
    if (typeof window.initializeThreatenedZonesLayer === 'function') {
        window.initializeThreatenedZonesLayer().catch(err => {
            console.warn('Threatened species evaluation zones initialization failed:', err);
        });
    }
    
    try { if (typeof window.createLegendControl === 'function') { window.createLegendControl(); } } catch (e) { console.warn('Legend control initialization failed:', e); }

    // Add a metric scale bar to the bottom-left corner
    L.control.scale({ position: 'bottomleft', metric: true, imperial: false }).addTo(map);
    setupDistanceMeasurement(map);

    return { map, geometryLayer, stats, updateStatus };
};

/**
 * Set exclude status to a specific value (true/false) for an observation ID
 * This delegates to the efficient batch path so updates happen in a single-pass
 */
window.setExclude = async function(obsId, excluded) {
    try {
        if (!obsId) return { success: false, error: 'no-id' };
        // Use batch function for consistent, efficient updates
        const res = await window.setExcludeBatch([obsId], excluded, 100);
        if (!res || typeof res.processed !== 'number') {
            return { success: false, error: 'batch-failed' };
        }
        const success = res.processed > 0;
        // Ensure legend sync was attempted
        if (typeof window.syncLegendWithFeatures === 'function') {
            try { window.syncLegendWithFeatures(); } catch (e) { console.warn('Legend sync failed:', e); }
        }
        return { success, excluded: !!excluded };
    } catch (e) {
        console.error('Error setting exclude:', e);
        return { success: false, error: e && e.message };
    }
};

/**
 * Batch set exclude for many observation IDs. Sends requests in parallel chunks
 * and applies the same layer update logic as `window.setExclude` for each
 * successful response. Returns a summary {processed, failed}.
 */
window.setExcludeBatch = async function(obsIds, excluded, batchSize = 100) {
    if (!Array.isArray(obsIds) || obsIds.length === 0) return { processed: 0, failed: 0 };
    const ids = obsIds.map(id => String(id));
    let processed = 0;
    let failed = 0;
    const updatedIdsAll = [];

    // Process in sequential chunks to avoid overly large payloads
    for (let i = 0; i < ids.length; i += batchSize) {
        const chunk = ids.slice(i, i + batchSize);
        try {
            const res = await fetch('/api/observations/exclude', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: chunk, excluded: !!excluded })
            });

            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                console.error('Batch exclude chunk failed:', err.error || res.statusText || 'request-failed');
                failed += chunk.length;
                continue;
            }

            const data = await res.json().catch(() => ({}));
            const updated = Array.isArray(data.updated_ids) ? data.updated_ids.map(String) : [];
            const proc = typeof data.processed === 'number' ? data.processed : updated.length;
            const fail = typeof data.failed === 'number' ? data.failed : (chunk.length - proc);
            processed += proc;
            failed += fail;
            updated.forEach(id => updatedIdsAll.push(String(id)));
        } catch (e) {
            console.error('Error in batch exclude request:', e);
            failed += chunk.length;
        }
    }

    // Single-pass update of map layers and grid features using all updated ids
    try {
        if (Array.isArray(updatedIdsAll) && updatedIdsAll.length > 0) {
            const updatedSet = new Set(updatedIdsAll.map(String));

            if (window.sharedGeometryLayer && typeof window.sharedGeometryLayer.eachLayer === 'function') {
                window.sharedGeometryLayer.eachLayer(function(layer) {
                    const props = (layer.feature && layer.feature.properties) || layer.feature || {};
                    const layerDbId = props._db_id || props.db_id;
                    if (layerDbId && updatedSet.has(String(layerDbId))) {
                        props.excluded = !!excluded;
                        try {
                            const el = (typeof layer.getElement === 'function') ? layer.getElement() : null;
                            if (el && el.classList) {
                                // remove any existing accuracy-related classes so we can re-add correct one
                                el.classList.remove('accuracy-1-10','accuracy-11-100','accuracy-101-1000','accuracy-1001-10000','accuracy-10001-100000');

                                if (excluded) {
                                    // excluded state overrides accuracy colouring
                                    el.classList.add('geom-excluded');
                                    el.classList.remove('geom-included');

                                    // ensure grey styling persists
                                    el.setAttribute('stroke', '#888888');
                                    el.setAttribute('fill', '#acacac');
                                } else {
                                    el.classList.remove('geom-excluded');

                                    const accClass = window.getAccuracyClass(props && props['gathering.interpretations.coordinateAccuracy']);
                                    if (accClass) {
                                        el.classList.add(accClass);
                                        // clear any explicit attributes so CSS handles color
                                        el.removeAttribute('stroke');
                                        el.removeAttribute('fill');
                                    } else {
                                        el.classList.add('geom-included');
                                        el.setAttribute('stroke', '#940000');
                                        el.setAttribute('fill', '#cc4141');
                                    }
                                }
                            }
                        } catch (e) { /* ignore styling errors */ }
                    }
                });
            }

            if (window.sharedGridFeatures && Array.isArray(window.sharedGridFeatures)) {
                window.sharedGridFeatures.forEach(f => {
                    const fId = f && f.properties && (f.properties._db_id || f.properties.db_id);
                    if (fId && updatedSet.has(String(fId))) {
                        f.properties = f.properties || {};
                        f.properties.excluded = !!excluded;
                    }
                });
            }
        }
    } catch (e) {
        console.error('Error updating layer styles after batch exclude:', e);
    }

    // Recalculate grid and sync legend once after all updates
    if (typeof window.recalculateGrid === 'function') { try { window.recalculateGrid(); } catch (e) { /* ignore */ } }
    if (typeof window.syncLegendWithFeatures === 'function') {
        try { window.syncLegendWithFeatures(); } catch (e) { console.warn('Legend sync failed:', e); }
    }

    // Mark calculations as outdated if observations were actually updated
    if (processed > 0 && typeof window.markCalculationOutdated === 'function') {
        try { window.markCalculationOutdated('all'); } catch (e) { console.warn('Could not mark calculations as outdated:', e); }
    }
    if (processed > 0 && typeof window.loadTaxonHistory === 'function') {
        window.loadTaxonHistory(true);
    }

    return { processed, failed };
};

window.loadTaxonHistory = async function(reset) {
    const list = document.getElementById('historyList');
    const moreButton = document.getElementById('historyMoreButton');
    if (!list || !window.MX_ID) return;

    const page = reset ? 1 : (window._historyPage || 1) + 1;
    if (reset) {
        list.textContent = 'Historiaa ladataan...';
        if (moreButton) moreButton.hidden = true;
    }

    try {
        const params = new URLSearchParams({ page: String(page), per_page: '20' });
        const response = await fetch('/api/taxons/' + encodeURIComponent(window.MX_ID) + '/history?' + params);
        const data = await response.json().catch(function() { return {}; });
        if (!response.ok || !data.success) throw new Error(data.error || response.statusText);

        window._historyPage = page;
        if (reset) list.replaceChildren();
        if (!data.events.length && reset) {
            list.textContent = 'Tämän lajin dataa ei ole vielä muokattu.';
        } else {
            data.events.forEach(function(event) { list.appendChild(createHistoryEventElement(event)); });
        }
        if (moreButton) moreButton.hidden = page >= data.pagination.pages;
    } catch (error) {
        if (reset) list.textContent = 'Historian lataaminen epäonnistui.';
        console.error('Failed to load taxon history:', error);
    }
};

function createHistoryEventElement(event) {
    const labels = {
        dataset_imported: 'Aineisto ladattu',
        point_added: 'Havaintopiste lisätty',
        point_deleted: 'Havaintopiste poistettu',
        csv_imported: 'CSV ladattu',
        excel_imported: 'Excel ladattu',
        gis_imported: 'GIS-tiedosto ladattu',
        dataset_deleted: 'Aineisto poistettu'
    };
    const entry = document.createElement('article');
    entry.className = 'history-entry';
    const action = document.createElement('strong');
    action.textContent = labels[event.event_type] || event.event_type;
    const metadata = document.createElement('span');
    const date = new Date(event.occurred_at);
    const details = [
        event.actor_name || 'Tuntematon käyttäjä',
        isNaN(date.getTime()) ? event.occurred_at : date.toLocaleString('fi-FI'),
    ];
    if (event.dataset_name || event.dataset_id) details.push(event.dataset_name || event.dataset_id);
    metadata.textContent = details.join(' | ');
    entry.append(action, metadata);
    return entry;
}

/**
 * Generic paginated observations fetcher. Calls `perFeature(feature)` for
 * each feature and `onComplete(meta)` once all pages are processed.
 * Expects an `updateStatus` function to display progress.
 */
window.fetchAllObservationsGeneric = async function(datasetId, perFeature, updateStatus, onComplete) {
    updateStatus('Ladataan havaintoja...');
    try {
        const firstResponse = await fetch(`/api/observations/${datasetId}?page=1&per_page=1000&`);
        if (!firstResponse.ok) throw new Error(`HTTP error! status: ${firstResponse.status}`);
        const firstData = await firstResponse.json();

        if (!firstData.features || firstData.features.length === 0) {
            updateStatus('Tälle aineistolle ei löytynyt havaintoja');
            return;
        }

        // Dataset name may be returned at top-level (`dataset_name`) or inside feature properties.
        const datasetName = firstData.dataset_name || 'Tuntematon aineisto';

        const totalPages = (firstData.pagination && firstData.pagination.pages) || 1;
        const total = (firstData.pagination && firstData.pagination.total) || firstData.features.length;

        updateStatus(`Ladataan ${datasetName} (sivu 1 / ${totalPages})...`);

        firstData.features.forEach(f => perFeature(f));

        // If there are more pages, fetch them with a limited concurrency to avoid flooding the server/browser.
        if (totalPages > 1) {
            const pages = [];
            for (let p = 2; p <= totalPages; p++) pages.push(p);

            const concurrency = 5; // Tunable: number of parallel page fetches
            let idx = 0;
            const workers = Array.from({ length: Math.min(concurrency, pages.length) }, async () => {
                while (true) {
                    let p;
                    // Fetch next page index atomically
                    p = pages[idx++];
                    if (typeof p === 'undefined') break;

                    try {
                        updateStatus(`Ladataan ${datasetName} (sivu ${p} / ${totalPages})...`);
                        const res = await fetch(`/api/observations/${datasetId}?page=${p}&per_page=1000`);
                        if (!res.ok) {
                            console.warn(`Page ${p} fetch failed with status ${res.status}`);
                            continue;
                        }
                        const data = await res.json();
                        if (data && data.features && Array.isArray(data.features)) {
                            data.features.forEach(f => perFeature(f));
                        }
                    } catch (e) {
                        console.error(`Failed to fetch page ${p}:`, e);
                    }
                }
            });

            await Promise.all(workers);
        }

        if (typeof onComplete === 'function') {
            onComplete({ datasetName, totalPages, total });
        }
    } catch (err) {
        console.error('Error fetching observations:', err);
        updateStatus(`Virhe ladattaessa aineistoa: ${err.message}`);
    }
};

window.updateManualObservationLocality = async function(observationId, locality) {
    const response = await fetch(`/api/taxons/${encodeURIComponent(window.MX_ID)}/observations/${observationId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locality })
    });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || response.statusText);

    const savedLocality = locality.trim();
    if (window.sharedGeometryLayer) {
        window.sharedGeometryLayer.eachLayer(function(layer) {
            const props = layer.feature && layer.feature.properties;
            if (props && String(props._db_id) === String(observationId)) {
                if (savedLocality) props['gathering.locality'] = savedLocality;
                else delete props['gathering.locality'];
            }
        });
    }
    if (window.sharedMap) window.sharedMap.closePopup();
    return savedLocality;
};

/**
 * Function to create geometry layers without adding to map (for batch processing)
 * Returns the created layer(s) or array of layers
 * Depends on: createPopupContent from map-ui.js
 */
window.createGeometryLayers = function(geometry, properties) {
    if (!geometry || !geometry.type) return null;

    const popupContent = createPopupContent(properties || {});
    const excluded = properties && (properties.excluded === true || properties.excluded === '1' || properties.excluded === 1);
    
    // Determine class based on coordinate accuracy (prioritize accuracy over excluded status)
    let className = excluded ? 'geom-excluded' : 'geom-included';
    const isManualPoint = properties && properties._dataset_id === 'manual-map-observations';
    if (isManualPoint) className += ' manual-observation-point';
    // accuracy stored under the same path used by createPopupContent
    const accuracyClass = window.getAccuracyClass(properties && properties['gathering.interpretations.coordinateAccuracy']);
    if (accuracyClass) {
        className = accuracyClass;
    }
    if (isManualPoint) className += ' manual-observation-point';

    function createLayer(geom) {
        if (geom.type === 'Point') {
            const lat = geom.coordinates[1], lon = geom.coordinates[0];
            const marker = L.circleMarker([lat, lon], {
                radius: 7,
                className: className,
                pane: 'observationPointPane',
                weight: 1,
                opacity: 1,
                fillOpacity: 0.8
            });
            marker.feature = marker.feature || {};
            marker.feature.properties = properties || {};
            marker.feature.geometry = geom;
            try { addToDataset(marker, properties); } catch (e) {}
            return marker;
        } else if (geom.type === 'LineString') {
            const latLngs = geom.coordinates.map(c => [c[1], c[0]]);
            const line = L.polyline(latLngs, { className: className, pane: 'observationLinePane', weight: 7, opacity: 0.8 });
            line.bindPopup(popupContent);
            line.feature = line.feature || {};
            line.feature.properties = properties || {};
            line.feature.geometry = geom;
            try { addToDataset(line, properties); } catch (e) {}
            return line;
        } else if (geom.type === 'Polygon') {
            const latLngs = geom.coordinates.map(ring => ring.map(c => [c[1], c[0]]));
            const poly = L.polygon(latLngs, { className: `${className} geom-polygon`, pane: 'observationPolygonPane', weight: 2, opacity: 0.8, fillOpacity: 0.2 });
            const polyDbId = properties && (properties._db_id || properties.db_id);
            const polyPopup = polyDbId
                ? createPopupContent(properties || {}, { showConvertBtn: true })
                : popupContent;
            poly.bindPopup(polyPopup);
            poly.feature = poly.feature || {};
            poly.feature.properties = properties || {};
            poly.feature.geometry = geom;
            try { addToDataset(poly, properties); } catch (e) {}
            return poly;
        } else if (geom.type === 'MultiPoint' || geom.type === 'MultiLineString' || geom.type === 'MultiPolygon') {
            const subType = geom.type.replace('Multi', '');
            const layers = [];
            if (geom.coordinates && Array.isArray(geom.coordinates)) {
                geom.coordinates.forEach(coords => {
                    const subLayer = createLayer({ type: subType, coordinates: coords });
                    if (subLayer) layers.push(subLayer);
                });
            }
            return layers;
        } else if (geom.type === 'GeometryCollection' && geom.geometries && Array.isArray(geom.geometries)) {
            const layers = [];
            geom.geometries.forEach(g => {
                const subLayer = createLayer(g);
                if (subLayer) {
                    if (Array.isArray(subLayer)) layers.push(...subLayer);
                    else layers.push(subLayer);
                }
            });
            return layers;
        }
        return null;
    }

    return createLayer(geometry);
};

/**
 * Toggle excluded flag for an observation by DB id
 * Button element passed as `btn`. Uses `setExclude` and updates UI.
 */
window.toggleExclude = async function(obsId, btn) {
    try {
        if (!obsId) return;
        const current = btn.getAttribute('data-excluded') === '1';
        const newValue = !current;

        const data = await window.setExclude(obsId, newValue);
        if (!data || !data.success) {
            window.mapDialogs.notify('Päivitys epäonnistui: ' + (data && data.error ? data.error : 'tuntematon virhe'));
            return;
        }

        // Update button state
        btn.setAttribute('data-excluded', data.excluded ? '1' : '0');
        btn.textContent = data.excluded ? 'Sisällytä' : 'Piilota';

        // If a multi-feature popup is open, update its entry class and stored properties
        try {
            if (window._currentMultiFeatures && Array.isArray(window._currentMultiFeatures)) {
                for (let i = 0; i < window._currentMultiFeatures.length; i++) {
                    const f = window._currentMultiFeatures[i];
                    const fId = f && f.properties && (f.properties._db_id || f.properties.db_id);
                    if (fId && String(fId) === String(obsId)) {
                        f.properties = f.properties || {};
                        f.properties.excluded = data.excluded;
                        const item = document.querySelector(`.multi-feature-popup .feature-item[data-feature-index="${i}"]`);
                        if (item) {
                            if (data.excluded) item.classList.add('excluded-feature'); else item.classList.remove('excluded-feature');
                        }
                        break;
                    }
                }
            }
        } catch (e) { /* ignore */ }

        // Note: the actual layer styling and legend sync have already been handled by setExcludeBatch
    } catch (e) {
        console.error('Error toggling exclude:', e);
        window.mapDialogs.notify('Virhe poiston vaihtamisessa: ' + e.message);
    }
};

// Helper: Add a created Leaflet layer to the dataset group and update counts/UI
// (moved from map-shared.js, kept here because it's used by createGeometryLayers)
function addToDataset(layer, properties) {
    try {
        const dsId = (properties && (properties._dataset_id || properties.dataset_id)) || 'unknown';
        const dsName = (properties && (properties.dataset_name || properties.dataset_name)) || dsId;
        
        // Ensure dataset layer exists
        window.datasetLayers = window.datasetLayers || {};
        if (!window.datasetLayers[dsId]) {
            const g = L.layerGroup().addTo(window.sharedMap);
            window.datasetLayers[dsId] = { group: g, name: dsName || dsId, count: 0 };
        }
        
        const dsEntry = window.datasetLayers[dsId];
        dsEntry.group.addLayer(layer);
        dsEntry.count = (dsEntry.count || 0) + 1;
        
        // Update count display if it exists
        const safe = 'ds-' + String(dsId || '').replace(/[^a-z0-9_-]/ig, '_');
        const countEl = document.getElementById('legend-count-' + safe);
        if (countEl) countEl.textContent = dsEntry.count;
    } catch (e) {
        console.warn('addToDataset error', e);
    }
}

/**
 * Polygon → Point conversion functions
 */

/**
 * Enter conversion mode for a polygon observation.
 * Hides the polygon, shows a draggable point at the centroid constrained to
 * stay inside the original polygon boundary, and shows Save/Cancel controls.
 */
window.startPolygonToPointConversion = function(obsId) {
    if (!obsId) return;

    if (window._addingObservation) {
        window.mapDialogs.notify('Peruuta havaintopisteen lisääminen ensin.');
        return;
    }

    // Prevent two concurrent conversions
    if (window._conversionActiveObs) {
        window.mapDialogs.notify('Muunnos on jo käynnissä. Tallenna tai peruuta se ensin.');
        return;
    }

    // Find all layers belonging to this observation
    const foundLayers = [];
    let savedGeometry = null;
    let savedProperties = null;

    if (window.sharedGeometryLayer) {
        window.sharedGeometryLayer.eachLayer(function(layer) {
            const props = (layer.feature && layer.feature.properties) || layer.feature || {};
            const id = props._db_id || props.db_id;
            if (id && String(id) === String(obsId)) {
                foundLayers.push(layer);
                if (!savedGeometry && layer.feature && layer.feature.geometry) {
                    savedGeometry = layer.feature.geometry;
                    savedProperties = props;
                }
            }
        });
    }

    if (!foundLayers.length || !savedGeometry) {
        window.mapDialogs.notify('Havaintoa ei löytynyt kartalta.');
        return;
    }

    // Close any open popup
    window.sharedMap.closePopup();

    // Remove polygon layers temporarily (keep reference for cancel)
    const hiddenLayers = [];
    foundLayers.forEach(function(l) {
        try { window.sharedGeometryLayer.removeLayer(l); } catch (e) {}
        const dsId = savedProperties && (savedProperties._dataset_id || savedProperties.dataset_id);
        if (dsId && window.datasetLayers && window.datasetLayers[dsId]) {
            try { window.datasetLayers[dsId].group.removeLayer(l); } catch (e) {}
        }
        hiddenLayers.push(l);
    });

    // Show original polygon outline as a reference overlay so the user can see the boundary
    const refLayer = L.geoJSON({ type: 'Feature', geometry: savedGeometry, properties: {} }, {
        style: {
            color: '#3b82f6',
            weight: 2,
            opacity: 0.8,
            fillColor: '#3b82f6',
            fillOpacity: 0.08,
            dashArray: '6,4'
        }
    }).addTo(window.sharedMap);

    // Compute centroid as starting position
    const centroid = window.polygonCentroid(savedGeometry);
    let lastValidLatLng = L.latLng(centroid.lat, centroid.lng);

    // Draggable marker using a divIcon styled as a circle
    const dragIcon = L.divIcon({
        className: 'geom-conversion-mode',
        iconSize: [20, 20],
        iconAnchor: [10, 10]
    });

    const dragMarker = L.marker([centroid.lat, centroid.lng], {
        draggable: true,
        icon: dragIcon,
        zIndexOffset: 1000
    }).addTo(window.sharedMap);

    // During drag: validate position against polygon boundary and snap back if outside
    dragMarker.on('drag', function(e) {
        const ll = e.target.getLatLng();
        if (window.pointInPolygonGeometry([ll.lng, ll.lat], savedGeometry)) {
            lastValidLatLng = ll;
        } else {
            e.target.setLatLng(lastValidLatLng);
        }
    });

    dragMarker.on('dragend', function(e) {
        const ll = e.target.getLatLng();
        if (!window.pointInPolygonGeometry([ll.lng, ll.lat], savedGeometry)) {
            e.target.setLatLng(lastValidLatLng);
        } else {
            lastValidLatLng = ll;
        }
    });

    // Inject conversion panel into the map container
    const mapContainer = window.sharedMap.getContainer();
    const existingPanel = document.getElementById('conversion-panel');
    if (existingPanel) existingPanel.remove();

    const panel = document.createElement('div');
    panel.id = 'conversion-panel';
    panel.innerHTML =
        '<div class="conversion-panel-inner">' +
        '<p class="conversion-instruction">Siirrä piste haluamaasi sijaintiin sinisen alueen sisällä, sitten tallenna.</p>' +
        '<div class="conversion-actions">' +
        '<button class="conversion-save-btn" onclick="window._confirmPolygonToPoint()">Tallenna</button>' +
        '<button class="conversion-cancel-btn" onclick="window._cancelPolygonToPoint()">Peruuta</button>' +
        '</div></div>';
    mapContainer.appendChild(panel);

    // Store conversion state globally so confirm/cancel can access it
    window._conversionActiveObs = {
        obsId: obsId,
        hiddenLayers: hiddenLayers,
        dragMarker: dragMarker,
        refLayer: refLayer,
        savedGeometry: savedGeometry,
        savedProperties: savedProperties,
        getLatLng: function() { return lastValidLatLng; }
    };
};

/**
 * Save the converted point position to the database and swap the polygon layer.
 */
window._confirmPolygonToPoint = async function() {
    const state = window._conversionActiveObs;
    if (!state) return;

    const ll = state.getLatLng();
    const newGeometry = { type: 'Point', coordinates: [ll.lng, ll.lat] };

    // Disable buttons while saving
    const panel = document.getElementById('conversion-panel');
    if (panel) panel.querySelectorAll('button').forEach(function(b) { b.disabled = true; b.textContent = b.className.includes('save') ? 'Tallennetaan...' : b.textContent; });

    try {
        const res = await fetch('/api/observation/' + state.obsId + '/geometry', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ geometry: newGeometry })
        });

        if (!res.ok) {
            const err = await res.json().catch(function() { return {}; });
            window.mapDialogs.notify('Muunnos epäonnistui: ' + (err.error || res.statusText));
            if (panel) panel.querySelectorAll('button').forEach(function(b) { b.disabled = false; });
            return;
        }

        // Clean up conversion UI
        try { window.sharedMap.removeLayer(state.dragMarker); } catch (e) {}
        try { window.sharedMap.removeLayer(state.refLayer); } catch (e) {}
        if (panel) panel.remove();

        // Create new point layer with original properties (geometry updated in-memory too)
        const newProps = Object.assign({}, state.savedProperties);
        newProps._has_modified_geometry = true;
        const newLayers = window.createGeometryLayers(newGeometry, newProps);
        if (newLayers) {
            (function addLayer(l) {
                if (Array.isArray(l)) { l.forEach(addLayer); return; }
                window.sharedGeometryLayer.addLayer(l);
            })(newLayers);
        }

        if (typeof window.syncLegendWithFeatures === 'function') {
            try { window.syncLegendWithFeatures(); } catch (e) {}
        }
        if (typeof window.recalculateGrid === 'function') {
            try { window.recalculateGrid(); } catch (e) {}
        }
        
        // Mark calculations as outdated since geometry was modified
        if (typeof window.markCalculationOutdated === 'function') {
            try { window.markCalculationOutdated('all'); } catch (e) { console.warn('Could not mark calculations as outdated:', e); }
        }

    } catch (e) {
        console.error('Error confirming polygon to point conversion:', e);
        window.mapDialogs.notify('Virhe muunnoksen tallennuksessa: ' + e.message);
        if (panel) panel.querySelectorAll('button').forEach(function(b) { b.disabled = false; });
        return;
    }

    window._conversionActiveObs = null;
};

/**
 * Cancel the conversion and restore the original polygon on the map.
 */
window._cancelPolygonToPoint = function() {
    const state = window._conversionActiveObs;
    if (!state) return;

    try { window.sharedMap.removeLayer(state.dragMarker); } catch (e) {}
    try { window.sharedMap.removeLayer(state.refLayer); } catch (e) {}

    // Restore hidden polygon layers
    state.hiddenLayers.forEach(function(l) {
        try { window.sharedGeometryLayer.addLayer(l); } catch (e) {}
        const props = (l.feature && l.feature.properties) || l.feature || {};
        const dsId = props._dataset_id || props.dataset_id;
        if (dsId && window.datasetLayers && window.datasetLayers[dsId]) {
            try { window.datasetLayers[dsId].group.addLayer(l); } catch (e) {}
        }
    });

    const panel = document.getElementById('conversion-panel');
    if (panel) panel.remove();

    window._conversionActiveObs = null;
};

/**
 * Move point within uncertainty radius
 */

/**
 * Enter move mode for a point observation.
 * Shows a draggable marker constrained within a circle whose radius equals
 * the feature's coordinateAccuracy value (metres). The original position and
 * all properties are preserved unless the user saves.
 */
window.startPointMoveConversion = function(obsId) {
    if (!obsId) return;

    if (window._addingObservation) {
        window.mapDialogs.notify('Peruuta havaintopisteen lisääminen ensin.');
        return;
    }

    if (window._conversionActiveObs) {
        window.mapDialogs.notify('Muunnos on jo käynnissä. Tallenna tai peruuta se ensin.');
        return;
    }

    // Find the CircleMarker layer
    let foundLayer = null;
    let savedProperties = null;
    let savedGeometry = null;

    if (window.sharedGeometryLayer) {
        window.sharedGeometryLayer.eachLayer(function(layer) {
            if (foundLayer) return;
            const props = (layer.feature && layer.feature.properties) || layer.feature || {};
            const id = props._db_id || props.db_id;
            if (id && String(id) === String(obsId)) {
                foundLayer = layer;
                savedProperties = props;
                savedGeometry = layer.feature && layer.feature.geometry;
            }
        });
    }

    if (!foundLayer || !savedGeometry) {
        window.mapDialogs.notify('Havaintoa ei löytynyt kartalta.');
        return;
    }

    const accuracyMeters = parseFloat(
        savedProperties['gathering.interpretations.coordinateAccuracy']
    );
    if (!accuracyMeters || isNaN(accuracyMeters) || accuracyMeters < 10) {
        window.mapDialogs.notify('Pistettä ei voi siirtää: koordinaattien tarkkuus on alle 10 metriä tai se puuttuu.');
        return;
    }

    window.sharedMap.closePopup();

    // Remove original point from both shared layer and dataset group
    const hiddenLayers = [];
    try { window.sharedGeometryLayer.removeLayer(foundLayer); } catch (e) {}
    const dsId = savedProperties._dataset_id || savedProperties.dataset_id;
    if (dsId && window.datasetLayers && window.datasetLayers[dsId]) {
        try { window.datasetLayers[dsId].group.removeLayer(foundLayer); } catch (e) {}
    }
    hiddenLayers.push(foundLayer);

    // Original position (Point coordinates are [lng, lat])
    const origLng = savedGeometry.coordinates[0];
    const origLat = savedGeometry.coordinates[1];
    const origLatLng = L.latLng(origLat, origLng);
    let lastValidLatLng = origLatLng;

    // Show accuracy circle as boundary reference
    const refLayer = L.circle(origLatLng, {
        radius: accuracyMeters,
        color: '#3b82f6',
        weight: 2,
        opacity: 0.8,
        fillColor: '#3b82f6',
        fillOpacity: 0.08,
        dashArray: '6,4'
    }).addTo(window.sharedMap);

    // Draggable marker at original position
    const dragIcon = L.divIcon({
        className: 'geom-conversion-mode',
        iconSize: [20, 20],
        iconAnchor: [10, 10]
    });

    const dragMarker = L.marker(origLatLng, {
        draggable: true,
        icon: dragIcon,
        zIndexOffset: 1000
    }).addTo(window.sharedMap);

    // Constrain drag to within the accuracy radius
    dragMarker.on('drag', function(e) {
        const ll = e.target.getLatLng();
        if (ll.distanceTo(origLatLng) <= accuracyMeters) {
            lastValidLatLng = ll;
        } else {
            e.target.setLatLng(lastValidLatLng);
        }
    });

    dragMarker.on('dragend', function(e) {
        const ll = e.target.getLatLng();
        if (ll.distanceTo(origLatLng) > accuracyMeters) {
            e.target.setLatLng(lastValidLatLng);
        } else {
            lastValidLatLng = ll;
        }
    });

    // Conversion panel (reuses same save/cancel functions as polygon conversion)
    const mapContainer = window.sharedMap.getContainer();
    const existingPanel = document.getElementById('conversion-panel');
    if (existingPanel) existingPanel.remove();

    const accuracyLabel = accuracyMeters >= 1000
        ? (accuracyMeters / 1000).toFixed(1) + ' km'
        : Math.round(accuracyMeters) + ' m';

    const panel = document.createElement('div');
    panel.id = 'conversion-panel';
    panel.innerHTML =
        '<div class="conversion-panel-inner">' +
        '<p class="conversion-instruction">Siirrä piste koordinaattien epätarkkuutta ('+ accuracyLabel +') kuvaavan ympyrän sisällä, sitten tallenna.</p>' +
        '<div class="conversion-actions">' +
        '<button class="conversion-save-btn" onclick="window._confirmPolygonToPoint()">Tallenna</button>' +
        '<button class="conversion-cancel-btn" onclick="window._cancelPolygonToPoint()">Peruuta</button>' +
        '</div></div>';
    mapContainer.appendChild(panel);

    // Shared state — _confirmPolygonToPoint and _cancelPolygonToPoint read from here
    window._conversionActiveObs = {
        obsId: obsId,
        hiddenLayers: hiddenLayers,
        dragMarker: dragMarker,
        refLayer: refLayer,
        savedGeometry: savedGeometry,
        savedProperties: savedProperties,
        getLatLng: function() { return lastValidLatLng; }
    };
};
