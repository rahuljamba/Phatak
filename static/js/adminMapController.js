/**
 * Admin Live Railway Map Controller
 *
 * UI Orchestrator for /admin Live Railway Map View.
 * Delegates all Kalman filtering, track snapping, and train-state management
 * to the platform-independent ES modules under ./railway/.
 */

import { TrainStateManager } from './railway/trainStateManager.js';
import { compassDirectionFromBearing } from './railway/geoUtils.js';

export class AdminRailwayMapController {
  constructor(options = {}) {
    this.getToken = options.getToken || (() => localStorage.getItem('phatak_admin_token'));
    this.onUnauthorized = options.onUnauthorized || (() => {});

    this.stateManager = new TrainStateManager();
    this.map = null;
    this.mapInitialized = false;
    this.mapStyle = 'night'; // 'night' | 'main'
    this.selectedCity = 'Ludhiana';
    this.pollIntervalSec = 5;
    this.isPaused = false;
    this.showRawGps = true;
    this.showLandmarks = true;
    this.showCrossings = true;

    this.topology = null;
    this.latestTrains = [];
    this.latestCrowd = [];
    this.selectedTrainNumber = null;
    this.selectedStationCode = null;

    // Smooth marker interpolation state
    this.trainMarkers = new Map(); // trainNumber -> { marker, el, currentLngLat, targetLngLat, bearing }
    this.rawGpsMarkers = new Map();
    this.stationMarkers = new Map();
    this.landmarkMarkers = [];
    this.crossingMarkers = [];
    this.animFrameId = null;

    // Connection / fallback tracking
    this.ws = null;
    this.wsReconnectTimer = null;
    this.pollFallbackTimer = null;
    this.tileErrorDetected = null;
    this.tomtomAlertMessage = null;
    this.simFlags = {
      gps_delay: false,
      train_offline: false,
      crowd_unavailable: false,
    };
  }

  async init() {
    if (this.mapInitialized) {
      if (this.map) {
        setTimeout(() => this.map.resize(), 60);
      }
      return;
    }

    this.mapInitialized = true;
    this._bindToolbarEvents();
    await this._loadConfig();
    this._initMapLibre();
    await this.loadCityTopology(this.selectedCity);
    this.connectStream();
    this._startAnimationLoop();
  }

  destroy() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
    if (this.pollFallbackTimer) clearInterval(this.pollFallbackTimer);
    if (this.animFrameId) cancelAnimationFrame(this.animFrameId);
  }

  _authHeaders() {
    const token = this.getToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  async _fetchJson(url) {
    const res = await fetch(url, { headers: this._authHeaders() });
    if (res.status === 401) {
      this.onUnauthorized();
      throw new Error('Admin session expired.');
    }
    if (!res.ok) {
      const text = await res.text();
      throw new Error(text || `HTTP ${res.status}`);
    }
    return res.json();
  }

  async _loadConfig() {
    try {
      const cfg = await this._fetchJson('/apis/admin/map/config');
      this.selectedCity = cfg.default_city || 'Ludhiana';
      this.pollIntervalSec = cfg.poll_interval_seconds || 5;

      const citySelect = document.getElementById('mapCitySelect');
      if (citySelect && Array.isArray(cfg.available_cities)) {
        citySelect.innerHTML = cfg.available_cities
          .map((c) => `<option value="${this._escapeHtml(c)}" ${c === this.selectedCity ? 'selected' : ''}>${this._escapeHtml(c)}</option>`)
          .join('');
      }

      const intervalSelect = document.getElementById('mapIntervalSelect');
      if (intervalSelect) {
        intervalSelect.value = String(this.pollIntervalSec);
      }

      this._renderTomTomHealthBanner(cfg.tomtom_status, cfg.tomtom_message);
    } catch (err) {
      console.error('Failed to load map config:', err);
      this._showBanner('error', 'Failed to load railway map configuration.');
    }
  }

  _initMapLibre() {
    const container = document.getElementById('tomtomRailwayMap');
    if (!container) return;

    if (typeof maplibregl === 'undefined') {
      this._showBanner('error', 'TomTom Map renderer failed to load (check CDN connectivity).');
      return;
    }

    const token = this.getToken();

    const styleSpec = this._buildTomTomRasterStyle(this.mapStyle);

    this.map = new maplibregl.Map({
      container: 'tomtomRailwayMap',
      style: styleSpec,
      center: [75.84938, 30.91225],
      zoom: 12,
      attributionControl: true,
      transformRequest: (url, resourceType) => {
        if (url.startsWith('/apis/admin/map/')) {
          return {
            url,
            headers: {
              Authorization: `Bearer ${this.getToken() || token || ''}`,
            },
          };
        }
        return { url };
      },
    });

    this.map.on('load', () => {
      this._setupGeoJsonLayers();
      if (this.topology) {
        this._renderTopologyOnMap(this.topology);
      }
      if (this.latestCrowd.length > 0) {
        this._renderCrowdLayer(this.latestCrowd);
      }
    });

    this.map.on('error', (e) => {
      const msg = e?.error?.message || '';
      if (msg.includes('401')) {
        this._renderTomTomHealthBanner('invalid_key', 'Invalid or expired TomTom API key. Railway vector overlay remains active.');
      } else if (msg.includes('503')) {
        this._renderTomTomHealthBanner('missing_key', 'TOMTOM_API_KEY not configured on server. Railway vector overlay active.');
      } else if (e?.sourceId === 'tomtom-raster-tiles') {
        this._renderTomTomHealthBanner('error', 'TomTom map tiles unavailable — displaying railway corridor overlay.');
      }
    });
  }

  _buildTomTomRasterStyle(styleName = 'night') {
    const isDark = styleName === 'night';
    return {
      version: 8,
      sources: {
        'tomtom-raster-tiles': {
          type: 'raster',
          tiles: [`/apis/admin/map/tiles/${styleName}/{z}/{x}/{y}.png`],
          tileSize: 256,
          attribution: '© TomTom Maps • © OpenStreetMap Railway Contributors',
        },
      },
      layers: [
        {
          id: 'map-fallback-bg',
          type: 'background',
          paint: {
            'background-color': isDark ? '#091122' : '#e2e8f0',
          },
        },
        {
          id: 'tomtom-tiles-layer',
          type: 'raster',
          source: 'tomtom-raster-tiles',
          minzoom: 0,
          maxzoom: 20,
        },
      ],
    };
  }

  _setupGeoJsonLayers() {
    if (!this.map) return;

    // 1. Railway Track Network Layer
    if (!this.map.getSource('railway-tracks')) {
      this.map.addSource('railway-tracks', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'railway-tracks-casing',
        type: 'line',
        source: 'railway-tracks',
        paint: {
          'line-color': '#0f172a',
          'line-width': 5,
          'line-opacity': 0.7,
        },
      });
      this.map.addLayer({
        id: 'railway-tracks-line',
        type: 'line',
        source: 'railway-tracks',
        paint: {
          'line-color': '#38bdf8',
          'line-width': 2.5,
          'line-dasharray': [2, 1.2],
          'line-opacity': 0.9,
        },
      });
    }

    // 2. Highlighted Active Train Route Layer
    if (!this.map.getSource('selected-train-route')) {
      this.map.addSource('selected-train-route', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'selected-train-route-glow',
        type: 'line',
        source: 'selected-train-route',
        paint: {
          'line-color': '#f59e0b',
          'line-width': 8,
          'line-opacity': 0.3,
        },
      });
      this.map.addLayer({
        id: 'selected-train-route-line',
        type: 'line',
        source: 'selected-train-route',
        paint: {
          'line-color': '#fbbf24',
          'line-width': 4,
          'line-opacity': 0.95,
        },
      });
    }

    // 3. Kalman Filtered Path Trail Layer
    if (!this.map.getSource('selected-train-trail')) {
      this.map.addSource('selected-train-trail', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'selected-train-trail-line',
        type: 'line',
        source: 'selected-train-trail',
        paint: {
          'line-color': '#10b981',
          'line-width': 3.5,
          'line-opacity': 0.9,
        },
      });
    }

    // 4. Station Crowd Radius Halos (Green / Yellow / Red / Gray)
    if (!this.map.getSource('station-crowd-halos')) {
      this.map.addSource('station-crowd-halos', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'station-crowd-halo-fill',
        type: 'circle',
        source: 'station-crowd-halos',
        paint: {
          'circle-radius': [
            'interpolate',
            ['linear'],
            ['zoom'],
            9, 14,
            13, 30,
            16, 48,
          ],
          'circle-color': ['get', 'color_hex'],
          'circle-opacity': 0.24,
          'circle-stroke-width': 2,
          'circle-stroke-color': ['get', 'color_hex'],
          'circle-stroke-opacity': 0.85,
        },
      });
    }
  }

  async loadCityTopology(city) {
    this.selectedCity = city;
    this.stateManager.reset();
    this._clearTrainAndStaticMarkers();

    try {
      const topo = await this._fetchJson(`/apis/admin/map/topology?city=${encodeURIComponent(city)}`);
      this.topology = topo;

      if (!topo.track_geometry_available) {
        this._showBanner('warn', 'Train route data unavailable for this city corridor.');
      } else {
        this._clearWarningBannerIfNoErrors();
      }

      if (this.map) {
        this.map.flyTo({
          center: [topo.center.longitude, topo.center.latitude],
          zoom: 12.2,
          speed: 1.4,
        });
        if (this.map.isStyleLoaded()) {
          this._setupGeoJsonLayers();
          this._renderTopologyOnMap(topo);
        }
      }

      this._updateTopologyCounters(topo);
      this._renderSearchDropdowns();
    } catch (err) {
      console.error('Failed loading topology:', err);
      this._showBanner('error', `Failed to load railway topology for ${city}.`);
    }
  }

  _renderTopologyOnMap(topo) {
    if (!this.map) return;

    // Update railway tracks GeoJSON
    const trackFeatures = (topo.tracks || []).map((t) => ({
      type: 'Feature',
      properties: { id: t.id, name: t.name },
      geometry: {
        type: 'LineString',
        coordinates: (t.coords || []).map(([lat, lon]) => [lon, lat]),
      },
    }));

    const trackSrc = this.map.getSource('railway-tracks');
    if (trackSrc) {
      trackSrc.setData({ type: 'FeatureCollection', features: trackFeatures });
    }

    // Add Railway Station markers
    this._renderStationMarkers(topo.stations || []);
    // Add Nearby Landmarks
    this._renderLandmarkMarkers(topo.landmarks || []);
    // Add Level Crossings (Phataks)
    this._renderCrossingMarkers(topo.crossings || []);
  }

  _renderStationMarkers(stations) {
    for (const m of this.stationMarkers.values()) m.marker.remove();
    this.stationMarkers.clear();

    if (!this.map) return;

    for (const st of stations) {
      const el = document.createElement('div');
      el.className = 'cursor-pointer select-none flex flex-col items-center group';
      el.innerHTML = `
        <div class="px-1.5 py-0.5 rounded-md bg-slate-900/95 border border-cyan-400/60 shadow-md flex items-center space-x-1 text-[10px] font-bold text-cyan-200 group-hover:scale-110 transition-transform">
          <span class="crowd-dot w-2 h-2 rounded-full bg-slate-400"></span>
          <span>${this._escapeHtml(st.code)}</span>
        </div>
      `;

      el.addEventListener('click', (e) => {
        e.stopPropagation();
        this.selectStation(st.code, true);
      });

      const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([st.longitude, st.latitude])
        .addTo(this.map);

      this.stationMarkers.set(st.code, { marker, el, station: st });
    }
  }

  _renderLandmarkMarkers(landmarks) {
    for (const m of this.landmarkMarkers) m.remove();
    this.landmarkMarkers = [];
    if (!this.map || !this.showLandmarks) return;

    for (const lm of landmarks) {
      const el = document.createElement('div');
      el.className = 'cursor-pointer select-none';
      el.innerHTML = `
        <div class="w-6 h-6 rounded-full bg-slate-900/90 border border-indigo-400/60 flex items-center justify-center text-xs shadow" title="${this._escapeHtml(lm.name)}">
          ${lm.icon || '📍'}
        </div>
      `;
      const popup = new maplibregl.Popup({ offset: 14, closeButton: false }).setHTML(`
        <div class="text-xs text-slate-900 font-sans p-0.5">
          <div class="font-bold">${this._escapeHtml(lm.name)}</div>
          <div class="text-[10px] text-slate-600">${this._escapeHtml(lm.category)} • ${this._escapeHtml(lm.source)}</div>
        </div>
      `);
      const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([lm.longitude, lm.latitude])
        .setPopup(popup)
        .addTo(this.map);
      this.landmarkMarkers.push(marker);
    }
  }

  _renderCrossingMarkers(crossings) {
    for (const m of this.crossingMarkers) m.remove();
    this.crossingMarkers = [];
    if (!this.map || !this.showCrossings) return;

    for (const cr of crossings.slice(0, 50)) {
      const el = document.createElement('div');
      el.className = 'cursor-pointer';
      el.innerHTML = `<div class="w-2.5 h-2.5 rounded-sm rotate-45 bg-amber-400/80 border border-slate-950 shadow-sm" title="${this._escapeHtml(cr.local_name || 'Phatak')}"></div>`;
      const popup = new maplibregl.Popup({ offset: 10, closeButton: false }).setHTML(`
        <div class="text-xs text-slate-900 p-0.5">
          <div class="font-bold">${this._escapeHtml(cr.local_name || 'Railway Crossing')}</div>
          <div class="text-[10px] text-slate-600">${this._escapeHtml(cr.official_lc_no || '')} • ${this._escapeHtml(cr.status || 'Manned')}</div>
        </div>
      `);
      const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([cr.longitude, cr.latitude])
        .setPopup(popup)
        .addTo(this.map);
      this.crossingMarkers.push(marker);
    }
  }

  _renderCrowdLayer(crowdItems) {
    if (!this.map) return;
    const src = this.map.getSource('station-crowd-halos');
    if (src) {
      const features = (crowdItems || []).map((c) => ({
        type: 'Feature',
        properties: {
          station_code: c.station_code,
          color_hex: c.color_hex || '#94A3B8',
          level: c.level,
        },
        geometry: {
          type: 'Point',
          coordinates: [c.longitude, c.latitude],
        },
      }));
      src.setData({ type: 'FeatureCollection', features });
    }

    // Update station badge dots
    const crowdByCode = new Map((crowdItems || []).map((c) => [c.station_code, c]));
    for (const [code, entry] of this.stationMarkers.entries()) {
      const dot = entry.el.querySelector('.crowd-dot');
      const crowdInfo = crowdByCode.get(code);
      if (dot) {
        dot.style.backgroundColor = crowdInfo?.color_hex || '#94A3B8';
      }
    }
  }

  // ==========================================================================
  // Live Stream (WebSocket + HTTP Polling Fallback)
  // ==========================================================================

  connectStream() {
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
    if (this.pollFallbackTimer) {
      clearInterval(this.pollFallbackTimer);
      this.pollFallbackTimer = null;
    }

    const token = this.getToken();
    if (!token) return;

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/admin/map?token=${encodeURIComponent(token)}&city=${encodeURIComponent(this.selectedCity)}&interval=${this.pollIntervalSec}`;

    this._setConnectionPill('connecting', 'Connecting live stream...');

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        this._setConnectionPill('live', 'Live WebSocket');
        if (this.pollFallbackTimer) {
          clearInterval(this.pollFallbackTimer);
          this.pollFallbackTimer = null;
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'telemetry') {
            this._handleTelemetryPayload(msg);
          }
        } catch (err) {
          console.error('Malformed telemetry payload:', err);
        }
      };

      ws.onclose = (ev) => {
        if (ev.code === 4401) {
          this.onUnauthorized();
          return;
        }
        this._setConnectionPill('reconnecting', 'Reconnecting to live data...');
        this._startPollingFallback();
        if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
        this.wsReconnectTimer = setTimeout(() => {
          if (!this.isPaused) this.connectStream();
        }, 4000);
      };

      ws.onerror = () => {
        this._setConnectionPill('reconnecting', 'Reconnecting to live data...');
      };
    } catch (err) {
      this._startPollingFallback();
    }
  }

  _startPollingFallback() {
    if (this.pollFallbackTimer) return;
    const poll = async () => {
      if (this.isPaused) return;
      try {
        const q = new URLSearchParams({
          city: this.selectedCity,
          simulate_gps_delay: String(this.simFlags.gps_delay),
          simulate_train_offline: String(this.simFlags.train_offline),
          simulate_crowd_unavailable: String(this.simFlags.crowd_unavailable),
        });
        const data = await this._fetchJson(`/apis/admin/map/live?${q.toString()}`);
        this._handleTelemetryPayload(data);
        this._setConnectionPill('polling', 'HTTP Polling Fallback');
      } catch (err) {
        this._showBanner('error', 'Live data connection lost. Retrying...');
      }
    };
    poll();
    this.pollFallbackTimer = setInterval(poll, this.pollIntervalSec * 1000);
  }

  _handleTelemetryPayload(payload) {
    const nowSec = Date.now() / 1000;
    const cityTracks = this.topology?.tracks || [];
    const rawTrains = payload.trains || [];
    const crowdItems = payload.crowd || [];
    const health = payload.feed_health || {};

    // Handle train/crowd availability fallback notices
    if (health.train_feed_status === 'unavailable') {
      this._showBanner('warn', 'Live location temporarily unavailable');
    } else if (health.crowd_feed_status === 'unavailable') {
      this._showBanner('warn', 'Crowd data unavailable — stations shown in gray');
    } else if (this.topology && !this.topology.track_geometry_available) {
      this._showBanner('warn', 'Train route data unavailable');
    } else {
      this._clearWarningBannerIfNoErrors();
    }

    // Run reusable Kalman Filter + Track Snapping + Route Matching pipeline!
    let normalizedTrains = [];
    if (rawTrains.length > 0) {
      normalizedTrains = this.stateManager.processBatch(rawTrains, nowSec, cityTracks);
    } else if (health.train_feed_status === 'unavailable') {
      // Keep showing last known locations with delayed status when feed drops!
      normalizedTrains = this.stateManager.getAllNormalizedTrains().map((t) => ({
        ...t,
        telemetryAlert: 'Showing last known location',
      }));
    }

    this.latestTrains = normalizedTrains;
    this.latestCrowd = crowdItems;

    // Auto-select first train if none selected yet
    if (!this.selectedTrainNumber && normalizedTrains.length > 0) {
      this.selectedTrainNumber = normalizedTrains[0].trainNumber;
    }

    this._syncTrainMarkers(normalizedTrains);
    this._renderCrowdLayer(crowdItems);
    this._updateSelectedTrainRouteHighlight();
    this._renderTrainList();
    this._renderSelectedTrainPanel();
    this._renderCrowdPanel();

    const syncLabel = document.getElementById('mapLastUpdate');
    if (syncLabel) {
      syncLabel.textContent = new Date().toLocaleTimeString('en-IN');
    }
  }

  _syncTrainMarkers(trains) {
    if (!this.map) return;

    const activeIds = new Set();

    for (const tr of trains) {
      activeIds.add(tr.trainNumber);
      const pos = tr.trackLocation || tr.filteredLocation;
      if (!pos) continue;

      const isSelected = tr.trainNumber === this.selectedTrainNumber;
      const lngLat = [pos.longitude, pos.latitude];

      let entry = this.trainMarkers.get(tr.trainNumber);
      if (!entry) {
        const el = document.createElement('div');
        el.className = 'cursor-pointer select-none';
        el.innerHTML = this._buildTrainMarkerHtml(tr, isSelected);
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          this.selectTrain(tr.trainNumber, false);
        });

        const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
          .setLngLat(lngLat)
          .addTo(this.map);

        entry = {
          marker,
          el,
          currentLngLat: [...lngLat],
          targetLngLat: [...lngLat],
          bearing: tr.bearingDeg,
        };
        this.trainMarkers.set(tr.trainNumber, entry);
      } else {
        entry.targetLngLat = [...lngLat];
        entry.bearing = tr.bearingDeg;
        entry.el.innerHTML = this._buildTrainMarkerHtml(tr, isSelected);
      }

      // Raw GPS ghost marker (shows raw noisy GPS coordinate vs Kalman track-snapped marker!)
      if (this.showRawGps && tr.rawLocation) {
        const rawLngLat = [tr.rawLocation.longitude, tr.rawLocation.latitude];
        let rawEntry = this.rawGpsMarkers.get(tr.trainNumber);
        if (!rawEntry) {
          const rawEl = document.createElement('div');
          rawEl.innerHTML = `<div class="w-2.5 h-2.5 rounded-full bg-rose-500/80 border border-white/70 shadow" title="Raw Noisy GPS: #${this._escapeHtml(tr.trainNumber)}"></div>`;
          const rawMarker = new maplibregl.Marker({ element: rawEl, anchor: 'center' })
            .setLngLat(rawLngLat)
            .addTo(this.map);
          this.rawGpsMarkers.set(tr.trainNumber, rawMarker);
        } else {
          rawEntry.setLngLat(rawLngLat);
        }
      } else if (this.rawGpsMarkers.has(tr.trainNumber)) {
        this.rawGpsMarkers.get(tr.trainNumber).remove();
        this.rawGpsMarkers.delete(tr.trainNumber);
      }
    }

    // Cleanup markers for trains no longer active
    for (const [id, entry] of this.trainMarkers.entries()) {
      if (!activeIds.has(id)) {
        entry.marker.remove();
        this.trainMarkers.delete(id);
      }
    }
    for (const [id, rawMarker] of this.rawGpsMarkers.entries()) {
      if (!activeIds.has(id)) {
        rawMarker.remove();
        this.rawGpsMarkers.delete(id);
      }
    }
  }

  _buildTrainMarkerHtml(tr, isSelected) {
    const ring = isSelected ? 'ring-2 ring-amber-400 scale-110' : '';
    const bg = tr.locationUncertain
      ? 'bg-amber-600 border-amber-200'
      : tr.telemetryAlert
        ? 'bg-orange-600 border-orange-200'
        : 'bg-blue-600 border-white';
    const rot = Math.round(tr.bearingDeg || 0);

    return `
      <div class="flex flex-col items-center transition-transform ${ring}">
        <div class="w-8 h-8 rounded-full ${bg} border-2 shadow-lg flex items-center justify-center relative" style="transform: rotate(${rot}deg);">
          <svg class="w-4 h-4 text-white" viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 2L19 20L12 16L5 20L12 2Z" />
          </svg>
        </div>
        <div class="mt-0.5 px-1.5 py-0.5 rounded bg-slate-950/95 border border-slate-700 text-[10px] font-mono font-bold text-white shadow whitespace-nowrap">
          🚆 ${this._escapeHtml(tr.trainNumber)} • ${Math.round(tr.speedKmh)} km/h
        </div>
      </div>
    `;
  }

  _startAnimationLoop() {
    const step = () => {
      for (const entry of this.trainMarkers.values()) {
        const cur = entry.currentLngLat;
        const tgt = entry.targetLngLat;
        const dx = tgt[0] - cur[0];
        const dy = tgt[1] - cur[1];
        if (Math.abs(dx) > 1e-7 || Math.abs(dy) > 1e-7) {
          cur[0] += dx * 0.14;
          cur[1] += dy * 0.14;
          entry.marker.setLngLat(cur);
        }
      }
      this.animFrameId = requestAnimationFrame(step);
    };
    this.animFrameId = requestAnimationFrame(step);
  }

  _updateSelectedTrainRouteHighlight() {
    if (!this.map) return;
    const routeSrc = this.map.getSource('selected-train-route');
    const trailSrc = this.map.getSource('selected-train-trail');
    const sel = this.latestTrains.find((t) => t.trainNumber === this.selectedTrainNumber);

    if (routeSrc) {
      if (sel && Array.isArray(sel.routeCoordinates) && sel.routeCoordinates.length >= 2) {
        routeSrc.setData({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: {
                type: 'LineString',
                coordinates: sel.routeCoordinates.map(([lat, lon]) => [lon, lat]),
              },
            },
          ],
        });
      } else {
        routeSrc.setData({ type: 'FeatureCollection', features: [] });
      }
    }

    if (trailSrc) {
      if (sel && Array.isArray(sel.trailCoordinates) && sel.trailCoordinates.length >= 2) {
        trailSrc.setData({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: {
                type: 'LineString',
                coordinates: sel.trailCoordinates,
              },
            },
          ],
        });
      } else {
        trailSrc.setData({ type: 'FeatureCollection', features: [] });
      }
    }
  }

  // ==========================================================================
  // Selection, Search & Toolbar Actions
  // ==========================================================================

  selectTrain(trainNumber, centerMap = true) {
    this.selectedTrainNumber = String(trainNumber);
    this._syncTrainMarkers(this.latestTrains);
    this._updateSelectedTrainRouteHighlight();
    this._renderTrainList();
    this._renderSelectedTrainPanel();

    if (centerMap) {
      this.centerOnSelectedTrain();
    }
  }

  selectStation(stationCode, centerMap = true) {
    this.selectedStationCode = stationCode;
    const st = (this.topology?.stations || []).find((s) => s.code === stationCode);
    if (st && centerMap && this.map) {
      this.map.flyTo({ center: [st.longitude, st.latitude], zoom: 14, speed: 1.3 });
    }
    this._renderCrowdPanel();
  }

  centerOnSelectedTrain() {
    const tr = this.latestTrains.find((t) => t.trainNumber === this.selectedTrainNumber);
    const pos = tr?.trackLocation || tr?.filteredLocation;
    if (pos && this.map) {
      this.map.flyTo({ center: [pos.longitude, pos.latitude], zoom: 14.2, speed: 1.4 });
    }
  }

  centerOnCity() {
    if (this.topology?.center && this.map) {
      this.map.flyTo({
        center: [this.topology.center.longitude, this.topology.center.latitude],
        zoom: 12.2,
        speed: 1.3,
      });
    }
  }

  centerOnBrowserLocation() {
    if (!navigator.geolocation || !this.map) {
      this._showBanner('warn', 'Browser geolocation is not available.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        this.map.flyTo({ center: [pos.coords.longitude, pos.coords.latitude], zoom: 13.5 });
      },
      () => {
        this._showBanner('warn', 'Location permission denied — centered on selected city.');
        this.centerOnCity();
      }
    );
  }

  togglePause() {
    this.isPaused = !this.isPaused;
    const btn = document.getElementById('mapPauseBtn');
    if (btn) {
      btn.innerHTML = this.isPaused ? '<span>▶</span><span>Resume</span>' : '<span>⏸</span><span>Pause</span>';
      btn.className = this.isPaused
        ? 'px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center space-x-1.5'
        : 'px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 text-xs font-bold flex items-center space-x-1.5';
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ action: this.isPaused ? 'pause' : 'resume' }));
    } else if (!this.isPaused) {
      this.connectStream();
    }
    if (this.isPaused) {
      this._setConnectionPill('paused', 'Updates Paused');
    } else {
      this._setConnectionPill('live', this.ws?.readyState === WebSocket.OPEN ? 'Live WebSocket' : 'Polling');
    }
  }

  setMapStyle(styleName) {
    this.mapStyle = styleName === 'main' ? 'main' : 'night';
    if (!this.map) return;
    this.map.setStyle(this._buildTomTomRasterStyle(this.mapStyle));
    this.map.once('styledata', () => {
      this._setupGeoJsonLayers();
      if (this.topology) this._renderTopologyOnMap(this.topology);
      if (this.latestCrowd.length > 0) this._renderCrowdLayer(this.latestCrowd);
      this._updateSelectedTrainRouteHighlight();
    });
  }

  // ==========================================================================
  // Panel Rendering
  // ==========================================================================

  _renderSelectedTrainPanel() {
    const panel = document.getElementById('selectedTrainPanel');
    if (!panel) return;

    const tr = this.latestTrains.find((t) => t.trainNumber === this.selectedTrainNumber);
    if (!tr) {
      panel.innerHTML = `
        <div class="p-4 text-center text-xs text-slate-400">
          No live trains active in this corridor. Select another train or city.
        </div>
      `;
      return;
    }

    const pos = tr.trackLocation || tr.filteredLocation;
    const alertBadge = tr.telemetryAlert
      ? `<div class="px-2.5 py-1 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[11px] font-semibold">⚠️ ${this._escapeHtml(tr.telemetryAlert)}</div>`
      : `<div class="px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px] font-semibold">✓ Track-Locked (Kalman Active)</div>`;

    const stopsHtml = (tr.routeStations || [])
      .map((s) => {
        const isNext = tr.nextStation && tr.nextStation.includes(`(${s.code})`);
        const isCurr = tr.currentStation && tr.currentStation.includes(`(${s.code})`);
        const cls = isNext
          ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
          : isCurr
            ? 'bg-blue-500/20 text-blue-300 border-blue-500/40'
            : 'bg-slate-800/80 text-slate-400 border-slate-700';
        return `<span class="px-2 py-0.5 rounded-md border text-[10px] font-mono ${cls}">${this._escapeHtml(s.name)} (${this._escapeHtml(s.code)})</span>`;
      })
      .join(' ');

    panel.innerHTML = `
      <div class="space-y-3">
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="flex items-center space-x-2">
              <span class="px-2 py-0.5 rounded-md bg-blue-600 text-white font-mono font-bold text-xs">#${this._escapeHtml(tr.trainNumber)}</span>
              <span class="text-[11px] font-semibold text-slate-400">${this._escapeHtml(tr.trainType)}</span>
            </div>
            <h4 class="text-sm font-extrabold text-white mt-1">${this._escapeHtml(tr.trainName)}</h4>
          </div>
          <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${tr.routeStatus.includes('Delayed') ? 'bg-amber-500/20 text-amber-300' : 'bg-emerald-500/20 text-emerald-300'}">
            ${this._escapeHtml(tr.routeStatus)}
          </span>
        </div>

        ${alertBadge}

        <div class="grid grid-cols-2 gap-2 text-xs">
          <div class="p-2.5 rounded-xl bg-slate-900/90 border border-slate-800">
            <div class="text-[10px] text-slate-400 uppercase font-bold">Speed</div>
            <div class="text-sm font-mono font-extrabold text-white mt-0.5">${tr.speedKmh} km/h</div>
          </div>
          <div class="p-2.5 rounded-xl bg-slate-900/90 border border-slate-800">
            <div class="text-[10px] text-slate-400 uppercase font-bold">Direction</div>
            <div class="text-sm font-mono font-extrabold text-cyan-300 mt-0.5">${this._escapeHtml(tr.directionLabel)}</div>
          </div>
          <div class="p-2.5 rounded-xl bg-slate-900/90 border border-slate-800">
            <div class="text-[10px] text-slate-400 uppercase font-bold">Nearest Station</div>
            <div class="text-[11px] font-semibold text-slate-200 mt-0.5 truncate" title="${this._escapeHtml(tr.currentStation)}">${this._escapeHtml(tr.currentStation)}</div>
          </div>
          <div class="p-2.5 rounded-xl bg-slate-900/90 border border-slate-800">
            <div class="text-[10px] text-slate-400 uppercase font-bold">Next Station</div>
            <div class="text-[11px] font-semibold text-amber-300 mt-0.5 truncate" title="${this._escapeHtml(tr.nextStation)}">${this._escapeHtml(tr.nextStation)}</div>
          </div>
        </div>

        <div class="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 text-[11px] space-y-1">
          <div class="flex justify-between">
            <span class="text-slate-400">Current Location:</span>
            <span class="font-mono text-slate-200">${pos ? `${pos.latitude.toFixed(5)}, ${pos.longitude.toFixed(5)}` : '--'}</span>
          </div>
          <div class="flex justify-between">
            <span class="text-slate-400">Active Track:</span>
            <span class="text-cyan-300 font-semibold truncate max-w-[170px]">${this._escapeHtml(tr.routeName)}</span>
          </div>
          <div class="flex justify-between">
            <span class="text-slate-400">Last Updated:</span>
            <span class="font-mono text-slate-300">${new Date(tr.lastUpdatedAt).toLocaleTimeString('en-IN')}</span>
          </div>
        </div>

        <!-- Kalman Filter Validation Telemetry -->
        <div class="p-2.5 rounded-xl bg-indigo-950/30 border border-indigo-500/30 text-[11px] space-y-1">
          <div class="text-[10px] font-bold uppercase tracking-wider text-indigo-300">Kalman Filter Diagnostics</div>
          <div class="flex justify-between">
            <span class="text-slate-400">Noise Smoothed:</span>
            <span class="font-mono text-emerald-300">${tr.kalmanMetrics.noiseReductionMeters} m</span>
          </div>
          <div class="flex justify-between">
            <span class="text-slate-400">Track Snap Offset:</span>
            <span class="font-mono text-cyan-300">${tr.trackDistanceMeters ?? '--'} m</span>
          </div>
          <div class="flex justify-between">
            <span class="text-slate-400">GPS Acc / Gain Weight:</span>
            <span class="font-mono text-slate-200">±${tr.gpsAccuracyMeters}m / ${tr.kalmanMetrics.measurementWeight}</span>
          </div>
          <div class="flex justify-between">
            <span class="text-slate-400">Outliers Rejected:</span>
            <span class="font-mono text-amber-300">${tr.kalmanMetrics.outlierRejectCount}</span>
          </div>
        </div>

        ${stopsHtml ? `<div><div class="text-[10px] font-bold text-slate-400 uppercase mb-1">Route Corridor Stations</div><div class="flex flex-wrap gap-1">${stopsHtml}</div></div>` : ''}
      </div>
    `;
  }

  _renderTrainList() {
    const container = document.getElementById('liveTrainsList');
    if (!container) return;

    const query = (document.getElementById('mapTrainSearchInput')?.value || '').trim().toLowerCase();
    const filtered = this.latestTrains.filter((t) => {
      if (!query) return true;
      return (
        t.trainNumber.toLowerCase().includes(query) ||
        t.trainName.toLowerCase().includes(query) ||
        t.nextStation.toLowerCase().includes(query)
      );
    });

    const badge = document.getElementById('liveTrainsCount');
    if (badge) badge.textContent = `${filtered.length}`;

    if (filtered.length === 0) {
      container.innerHTML = `<div class="text-xs text-slate-500 py-3 text-center">No matching live trains found.</div>`;
      return;
    }

    container.innerHTML = filtered
      .map((tr) => {
        const active = tr.trainNumber === this.selectedTrainNumber;
        return `
          <button
            onclick="window.adminMapCtrl.selectTrain('${this._escapeHtml(tr.trainNumber)}', true)"
            class="w-full text-left p-2.5 rounded-xl border transition-all ${active ? 'bg-blue-600/20 border-blue-500/60' : 'bg-slate-900/70 border-slate-800 hover:border-slate-700'}"
          >
            <div class="flex items-center justify-between">
              <span class="font-mono font-bold text-xs text-white">#${this._escapeHtml(tr.trainNumber)} • ${this._escapeHtml(tr.trainName)}</span>
              <span class="text-[11px] font-mono text-cyan-300">${tr.speedKmh} km/h</span>
            </div>
            <div class="flex items-center justify-between mt-1 text-[10px] text-slate-400">
              <span>Next: ${this._escapeHtml(tr.nextStation)}</span>
              <span>${this._escapeHtml(compassDirectionFromBearing(tr.bearingDeg))}</span>
            </div>
          </button>
        `;
      })
      .join('');
  }

  _renderCrowdPanel() {
    const container = document.getElementById('stationCrowdList');
    if (!container) return;

    const query = (document.getElementById('mapStationSearchInput')?.value || '').trim().toLowerCase();
    const filtered = (this.latestCrowd || []).filter((c) => {
      if (!query) return true;
      return (
        c.station_name.toLowerCase().includes(query) ||
        c.station_code.toLowerCase().includes(query)
      );
    });

    if (filtered.length === 0) {
      container.innerHTML = `<div class="text-xs text-slate-500 py-3 text-center">No matching stations found.</div>`;
      return;
    }

    container.innerHTML = filtered
      .slice(0, 14)
      .map((c) => {
        const active = c.station_code === this.selectedStationCode;
        const pctText = c.score_percent != null ? `${c.score_percent}%` : 'N/A';
        return `
          <button
            onclick="window.adminMapCtrl.selectStation('${this._escapeHtml(c.station_code)}', true)"
            class="w-full text-left p-2.5 rounded-xl border transition-all ${active ? 'bg-slate-800 border-cyan-500/50' : 'bg-slate-900/70 border-slate-800 hover:border-slate-700'}"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center space-x-2 min-w-0">
                <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background-color: ${c.color_hex}"></span>
                <span class="text-xs font-bold text-slate-200 truncate">${this._escapeHtml(c.station_name)}</span>
                <span class="text-[10px] font-mono text-slate-400">(${this._escapeHtml(c.station_code)})</span>
              </div>
              <span class="px-2 py-0.5 rounded text-[10px] font-mono font-bold shrink-0" style="background-color: ${c.color_hex}25; color: ${c.color_hex}">
                ${this._escapeHtml(c.label)} • ${pctText}
              </span>
            </div>
            <div class="text-[10px] text-slate-400 mt-1 flex justify-between">
              <span>${this._escapeHtml(c.platform_density || '')}</span>
              <span>${c.crowd_count_estimate != null ? `~${c.crowd_count_estimate} pax` : 'Sensor offline'}</span>
            </div>
          </button>
        `;
      })
      .join('');
  }

  _updateTopologyCounters(topo) {
    const stCount = document.getElementById('mapStationCount');
    const trkCount = document.getElementById('mapTrackCount');
    if (stCount) stCount.textContent = `${(topo.stations || []).length} Stations`;
    if (trkCount) trkCount.textContent = `${(topo.tracks || []).length} Track Segments`;
  }

  _renderSearchDropdowns() {
    this._renderTrainList();
    this._renderCrowdPanel();
  }

  _bindToolbarEvents() {
    document.getElementById('mapCitySelect')?.addEventListener('change', async (e) => {
      const city = e.target.value;
      await this.loadCityTopology(city);
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ action: 'set_city', city }));
      } else {
        this.connectStream();
      }
    });

    document.getElementById('mapIntervalSelect')?.addEventListener('change', (e) => {
      this.pollIntervalSec = Math.max(2, parseInt(e.target.value, 10) || 5);
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ action: 'set_interval', interval: this.pollIntervalSec }));
      } else if (this.pollFallbackTimer) {
        clearInterval(this.pollFallbackTimer);
        this.pollFallbackTimer = null;
        this._startPollingFallback();
      }
    });

    document.getElementById('mapStationSearchInput')?.addEventListener('input', () => this._renderCrowdPanel());
    document.getElementById('mapTrainSearchInput')?.addEventListener('input', () => this._renderTrainList());

    document.getElementById('mapToggleRawGps')?.addEventListener('change', (e) => {
      this.showRawGps = e.target.checked;
      this._syncTrainMarkers(this.latestTrains);
    });

    document.getElementById('mapToggleLandmarks')?.addEventListener('change', (e) => {
      this.showLandmarks = e.target.checked;
      if (this.topology) this._renderLandmarkMarkers(this.topology.landmarks || []);
    });

    document.getElementById('mapStyleSelect')?.addEventListener('change', (e) => {
      this.setMapStyle(e.target.value);
    });

    // Optional Fallback QA toggles
    document.getElementById('simGpsDelayToggle')?.addEventListener('change', (e) => {
      this.simFlags.gps_delay = e.target.checked;
      this._pushSimFlags();
    });
    document.getElementById('simCrowdOfflineToggle')?.addEventListener('change', (e) => {
      this.simFlags.crowd_unavailable = e.target.checked;
      this._pushSimFlags();
    });
  }

  _pushSimFlags() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ action: 'set_sim_flags', ...this.simFlags }));
    }
  }

  _clearTrainAndStaticMarkers() {
    for (const entry of this.trainMarkers.values()) entry.marker.remove();
    this.trainMarkers.clear();
    for (const m of this.rawGpsMarkers.values()) m.remove();
    this.rawGpsMarkers.clear();
  }

  _renderTomTomHealthBanner(status, message) {
    const el = document.getElementById('tomtomKeyStatusBadge');
    if (el) {
      if (status === 'ok') {
        el.textContent = 'TomTom: Active';
        el.className = 'px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[11px] font-bold';
      } else if (status === 'missing_key') {
        el.textContent = 'TomTom Key Missing (Overlay Active)';
        el.className = 'px-2.5 py-1 rounded-lg bg-amber-500/15 text-amber-300 border border-amber-500/30 text-[11px] font-bold';
      } else {
        el.textContent = 'TomTom Tile Error (Overlay Active)';
        el.className = 'px-2.5 py-1 rounded-lg bg-rose-500/15 text-rose-300 border border-rose-500/30 text-[11px] font-bold';
      }
    }
    if (status !== 'ok' && message) {
      this.tomtomAlertMessage = message;
      this.tileErrorDetected = status;
      this._showBanner('warn', message);
    } else if (status === 'ok') {
      this.tomtomAlertMessage = null;
      this.tileErrorDetected = null;
    }
  }

  _setConnectionPill(state, text) {
    const pill = document.getElementById('mapStreamStatusPill');
    if (!pill) return;
    const color =
      state === 'live'
        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
        : state === 'paused'
          ? 'bg-slate-800 text-slate-300 border-slate-700'
          : 'bg-amber-500/15 text-amber-300 border-amber-500/30';
    pill.className = `inline-flex items-center space-x-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-bold ${color}`;
    pill.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-current ${state === 'live' ? 'animate-pulse' : ''}"></span><span>${this._escapeHtml(text)}</span>`;
  }

  _showBanner(level, message) {
    const banner = document.getElementById('mapFallbackBanner');
    if (!banner) return;
    banner.classList.remove('hidden');
    banner.className =
      level === 'error'
        ? 'px-4 py-2.5 rounded-2xl bg-rose-500/15 border border-rose-500/30 text-rose-200 text-xs font-semibold flex items-center justify-between'
        : 'px-4 py-2.5 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs font-semibold flex items-center justify-between';
    banner.innerHTML = `<span>⚠️ ${this._escapeHtml(message)}</span>`;
  }

  _clearWarningBannerIfNoErrors() {
    const banner = document.getElementById('mapFallbackBanner');
    if (banner && !this.tileErrorDetected) {
      banner.classList.add('hidden');
    }
  }

  _escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}
