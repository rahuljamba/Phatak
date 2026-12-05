/**
 * Admin Crossing Map Controller (Full-Screen TomTom Light Overhead View)
 *
 * Renders:
 * - TomTom Light Base Map (default 'main', with optional 'night')
 * - TomTom Live Road Traffic Flow Layer around every Phatak crossing
 * - Strictly 12:00 Overhead Top-Down Camera (pitch = 0, bearing = 0, locked)
 * - Unbroken Full Punjab Railway Track Network (all 1,005 tracks)
 * - Custom Phatak Barrier Gate Icons, Railway Station Logos, and Small Rotated Train Icons
 * - Crowd Level Halos (Green / Yellow / Red / Gray) & City Landmarks
 * - All telemetry powered by reusable 4D Kalman Filter + Track Matching ES modules
 */

import { TrainStateManager } from './railway/trainStateManager.js';
import { compassDirectionFromBearing } from './railway/geoUtils.js';

function svgToDataUrl(svgString) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgString.trim());
}

function loadSvgImage(map, id, svgString) {
  return new Promise((resolve) => {
    if (map.hasImage(id)) {
      resolve();
      return;
    }
    const img = new Image(64, 64);
    img.onload = () => {
      try {
        if (!map.hasImage(id)) {
          map.addImage(id, img);
        }
      } catch (_) {}
      resolve();
    };
    img.onerror = () => resolve();
    img.src = svgToDataUrl(svgString);
  });
}

// Custom SVG Logo for Railway Crossing / Phatak Gate
const PHATAK_GATE_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <circle cx="32" cy="32" r="28" fill="#ffffff" stroke="#d97706" stroke-width="5"/>
  <rect x="13" y="27" width="38" height="8" rx="3" fill="#ef4444"/>
  <rect x="20" y="27" width="6" height="8" fill="#ffffff"/>
  <rect x="33" y="27" width="6" height="8" fill="#ffffff"/>
  <rect x="17" y="18" width="5" height="28" rx="2" fill="#1e293b"/>
  <rect x="42" y="18" width="5" height="28" rx="2" fill="#1e293b"/>
  <path d="M22 44 L42 44" stroke="#334155" stroke-width="3" stroke-linecap="round"/>
</svg>`;

// Custom SVG Logo for Railway Station
const STATION_ICON_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <rect x="6" y="6" width="52" height="52" rx="14" fill="#0f172a" stroke="#38bdf8" stroke-width="4"/>
  <path d="M16 44 V26 L32 16 L48 26 V44 Z" fill="#ffffff"/>
  <rect x="27" y="32" width="10" height="12" rx="2" fill="#0284c7"/>
  <rect x="20" y="26" width="5" height="5" rx="1" fill="#0284c7"/>
  <rect x="39" y="26" width="5" height="5" rx="1" fill="#0284c7"/>
  <rect x="14" y="45" width="36" height="4" rx="2" fill="#38bdf8"/>
</svg>`;

export class AdminRailwayMapController {
  constructor(options = {}) {
    this.getToken = options.getToken || (() => localStorage.getItem('phatak_admin_token'));
    this.onUnauthorized = options.onUnauthorized || (() => {});

    this.stateManager = new TrainStateManager();
    this.map = null;
    this.mapInitialized = false;

    // Default to TomTom Light Mode ('main')
    this.mapStyle = 'main';
    this.selectedCity = 'Ludhiana';
    this.pollIntervalSec = 5;
    this.isPaused = false;
    this.showTraffic = true;
    this.showLandmarks = true;
    this.showCrossings = true;
    this.showRawGps = false;

    this.punjabNetwork = null; // All 1005 tracks, 339 stations, 1851 crossings
    this.topology = null;
    this.latestTrains = [];
    this.latestCrowd = [];
    this.selectedTrainNumber = null;

    // Smooth marker interpolation state for trains
    this.trainMarkers = new Map();
    this.rawGpsMarkers = new Map();
    this.landmarkMarkers = [];
    this.animFrameId = null;

    this.ws = null;
    this.wsReconnectTimer = null;
    this.pollFallbackTimer = null;
    this.tileErrorDetected = null;
    this.tomtomAlertMessage = null;
    this.activePopup = null;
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

    await Promise.all([
      this._loadFullPunjabNetwork(),
      this.loadCityTopology(this.selectedCity),
    ]);

    this.connectStream();
    this._startAnimationLoop();
  }

  destroy() {
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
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
      this.mapStyle = cfg.default_style || 'main';

      const citySelect = document.getElementById('mapCitySelect');
      if (citySelect && Array.isArray(cfg.available_cities)) {
        citySelect.innerHTML = cfg.available_cities
          .map((c) => `<option value="${this._escapeHtml(c)}" ${c === this.selectedCity ? 'selected' : ''}>${this._escapeHtml(c)}</option>`)
          .join('');
      }

      const styleSelect = document.getElementById('mapStyleSelect');
      if (styleSelect) styleSelect.value = this.mapStyle;

      const intervalSelect = document.getElementById('mapIntervalSelect');
      if (intervalSelect) intervalSelect.value = String(this.pollIntervalSec);

      this._renderTomTomHealthBanner(cfg.tomtom_status, cfg.tomtom_message);
    } catch (err) {
      console.error('Failed to load map config:', err);
      this._showBanner('error', 'Failed to load railway map configuration.');
    }
  }

  async _loadFullPunjabNetwork() {
    try {
      const net = await this._fetchJson('/apis/admin/map/punjab-network');
      this.punjabNetwork = net;
      if (this.map && this.map.isStyleLoaded()) {
        this._renderPunjabNetworkLayers();
      }
      const trkCount = document.getElementById('mapTrackCount');
      const stCount = document.getElementById('mapStationCount');
      const crCount = document.getElementById('mapCrossingCount');
      if (trkCount) trkCount.textContent = `${(net.tracks || []).length} Punjab Tracks`;
      if (stCount) stCount.textContent = `${(net.stations || []).length} Stations`;
      if (crCount) crCount.textContent = `${(net.crossings || []).length} Phataks`;
    } catch (err) {
      console.error('Failed loading full Punjab network:', err);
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

    // Strict 12:00 Overhead Nadir Camera (pitch: 0, bearing: 0, tilt locked)
    this.map = new maplibregl.Map({
      container: 'tomtomRailwayMap',
      style: this._buildTomTomStyle(this.mapStyle),
      center: [75.84938, 30.91225],
      zoom: 12.2,
      pitch: 0,
      bearing: 0,
      minPitch: 0,
      maxPitch: 0,
      pitchWithRotate: false,
      dragRotate: false,
      touchPitch: false,
      attributionControl: true,
      transformRequest: (url) => {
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

    this.map.on('load', async () => {
      await this._registerMapIcons();
      this._setupGeoJsonLayers();
      if (this.punjabNetwork) {
        this._renderPunjabNetworkLayers();
      }
      if (this.topology) {
        this._renderCityExtras(this.topology);
      }
      if (this.latestCrowd.length > 0) {
        this._renderCrowdLayer(this.latestCrowd);
      }
    });

    this.map.on('error', (e) => {
      const msg = e?.error?.message || '';
      if (msg.includes('401')) {
        this._renderTomTomHealthBanner('invalid_key', 'Invalid or expired TomTom API key. Railway corridor overlay remains active.');
      } else if (msg.includes('503')) {
        this._renderTomTomHealthBanner('missing_key', 'TOMTOM_API_KEY not configured on server. Railway corridor overlay active.');
      } else if (e?.sourceId === 'tomtom-raster-tiles') {
        this._renderTomTomHealthBanner('error', 'TomTom map tiles unavailable — displaying railway corridor overlay.');
      }
    });
  }

  async _registerMapIcons() {
    if (!this.map) return;
    await Promise.all([
      loadSvgImage(this.map, 'phatak-gate-icon', PHATAK_GATE_SVG),
      loadSvgImage(this.map, 'railway-station-icon', STATION_ICON_SVG),
    ]);
  }

  _buildTomTomStyle(styleName = 'main') {
    const isDark = styleName === 'night';
    return {
      version: 8,
      sources: {
        'tomtom-raster-tiles': {
          type: 'raster',
          tiles: [`/apis/admin/map/tiles/${styleName}/{z}/{x}/{y}.png`],
          tileSize: 256,
          attribution: '© TomTom Maps & Traffic • © OpenStreetMap Railway Contributors',
        },
        'tomtom-traffic-flow': {
          type: 'raster',
          tiles: ['/apis/admin/map/traffic-tiles/{z}/{x}/{y}.png'],
          tileSize: 256,
        },
      },
      layers: [
        {
          id: 'map-fallback-bg',
          type: 'background',
          paint: {
            'background-color': isDark ? '#0b1220' : '#f1f5f9',
          },
        },
        {
          id: 'tomtom-tiles-layer',
          type: 'raster',
          source: 'tomtom-raster-tiles',
          minzoom: 0,
          maxzoom: 20,
        },
        {
          id: 'tomtom-traffic-layer',
          type: 'raster',
          source: 'tomtom-traffic-flow',
          minzoom: 6,
          maxzoom: 20,
          layout: {
            visibility: this.showTraffic ? 'visible' : 'none',
          },
          paint: {
            'raster-opacity': 0.9,
          },
        },
      ],
    };
  }

  _setupGeoJsonLayers() {
    if (!this.map) return;
    const isDark = this.mapStyle === 'night';

    // 1. Unbroken Full Punjab Railway Track Network (tolerance: 0 preserves unbroken lines on zoom out!)
    if (!this.map.getSource('railway-tracks')) {
      this.map.addSource('railway-tracks', {
        type: 'geojson',
        tolerance: 0,
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'railway-tracks-casing',
        type: 'line',
        source: 'railway-tracks',
        minzoom: 0,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-color': isDark ? '#020617' : '#0f172a',
          'line-width': ['interpolate', ['linear'], ['zoom'], 6, 3.2, 10, 4.5, 14, 6.5],
          'line-opacity': 0.85,
        },
      });
      this.map.addLayer({
        id: 'railway-tracks-line',
        type: 'line',
        source: 'railway-tracks',
        minzoom: 0,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-color': isDark ? '#38bdf8' : '#2563eb',
          'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1.8, 10, 2.6, 14, 4.0],
          'line-opacity': 0.95,
        },
      });
      // Subtle railway sleeper dashes on zoom >= 11
      this.map.addLayer({
        id: 'railway-tracks-ties',
        type: 'line',
        source: 'railway-tracks',
        minzoom: 11,
        layout: {
          'line-cap': 'butt',
          'line-join': 'round',
        },
        paint: {
          'line-color': '#ffffff',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1.2, 14, 2.0],
          'line-dasharray': [1.5, 2.5],
          'line-opacity': 0.75,
        },
      });
    }

    // 2. Highlighted Active Train Route
    if (!this.map.getSource('selected-train-route')) {
      this.map.addSource('selected-train-route', {
        type: 'geojson',
        tolerance: 0,
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'selected-train-route-line',
        type: 'line',
        source: 'selected-train-route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#f59e0b',
          'line-width': 5,
          'line-opacity': 0.95,
        },
      });
    }

    // 3. Station Crowd Radius Halos (Green / Yellow / Red / Gray)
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
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 12, 12, 26, 16, 44],
          'circle-color': ['get', 'color_hex'],
          'circle-opacity': 0.25,
          'circle-stroke-width': 2.5,
          'circle-stroke-color': ['get', 'color_hex'],
          'circle-stroke-opacity': 0.9,
        },
      });
    }

    // 4. All Punjab Level Crossings (Phataks) GPU Symbol Layer with Gate Logo
    if (!this.map.getSource('punjab-crossings')) {
      this.map.addSource('punjab-crossings', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'punjab-crossings-layer',
        type: 'symbol',
        source: 'punjab-crossings',
        minzoom: 9.5,
        layout: {
          'icon-image': 'phatak-gate-icon',
          'icon-size': ['interpolate', ['linear'], ['zoom'], 9.5, 0.32, 12, 0.45, 15, 0.6],
          'icon-allow-overlap': true,
          'text-field': ['step', ['zoom'], '', 12.8, ['get', 'official_lc_no']],
          'text-size': 10,
          'text-offset': [0, 1.5],
          'text-anchor': 'top',
        },
        paint: {
          'text-color': isDark ? '#fde68a' : '#9a3412',
          'text-halo-color': isDark ? '#0f172a' : '#ffffff',
          'text-halo-width': 1.5,
        },
      });

      this.map.on('click', 'punjab-crossings-layer', (e) => {
        const feat = e.features?.[0];
        if (!feat) return;
        const p = feat.properties;
        const coords = feat.geometry.coordinates;
        this._openPopup(
          coords,
          `
            <div class="text-xs text-slate-900 space-y-1 max-w-[230px]">
              <div class="font-extrabold text-amber-700">🚧 ${this._escapeHtml(p.local_name || 'Railway Phatak')}</div>
              <div class="text-[11px] text-slate-600">${this._escapeHtml(p.official_lc_no || '')} • ${this._escapeHtml(p.city || '')}</div>
              <div class="text-[11px]"><span class="font-semibold">Gate Type:</span> ${this._escapeHtml(p.status || 'Manned')}</div>
              <div class="text-[10px] text-emerald-700 font-semibold">Live TomTom Traffic Flow displayed on adjoining roads</div>
            </div>
          `
        );
      });
      this.map.on('mouseenter', 'punjab-crossings-layer', () => { this.map.getCanvas().style.cursor = 'pointer'; });
      this.map.on('mouseleave', 'punjab-crossings-layer', () => { this.map.getCanvas().style.cursor = ''; });
    }

    // 5. All Punjab Railway Stations GPU Symbol Layer with Station Logo
    if (!this.map.getSource('punjab-stations')) {
      this.map.addSource('punjab-stations', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'punjab-stations-layer',
        type: 'symbol',
        source: 'punjab-stations',
        minzoom: 6.5,
        layout: {
          'icon-image': 'railway-station-icon',
          'icon-size': ['interpolate', ['linear'], ['zoom'], 7, 0.35, 11, 0.5, 14, 0.65],
          'icon-allow-overlap': true,
          'text-field': ['step', ['zoom'], ['get', 'code'], 11.5, ['concat', ['get', 'name'], ' (', ['get', 'code'], ')']],
          'text-size': ['interpolate', ['linear'], ['zoom'], 7, 10, 12, 11.5],
          'text-offset': [0, 1.55],
          'text-anchor': 'top',
          'text-font': ['Open Sans Bold', 'Arial Unicode MS Bold'],
        },
        paint: {
          'text-color': isDark ? '#e0f2fe' : '#0f172a',
          'text-halo-color': isDark ? '#0f172a' : '#ffffff',
          'text-halo-width': 2,
        },
      });

      this.map.on('click', 'punjab-stations-layer', (e) => {
        const feat = e.features?.[0];
        if (!feat) return;
        const p = feat.properties;
        const coords = feat.geometry.coordinates;
        const crowd = this.latestCrowd.find((c) => c.station_code === p.code);
        const crowdHtml = crowd
          ? `<div class="mt-1 px-2 py-0.5 rounded font-bold text-[10px]" style="background:${crowd.color_hex}25;color:${crowd.color_hex}">Crowd: ${this._escapeHtml(crowd.label)} ${crowd.score_percent != null ? `(${crowd.score_percent}%)` : ''}</div>`
          : `<div class="mt-1 text-[10px] text-slate-500">Crowd: Checking station sensor...</div>`;

        this._openPopup(
          coords,
          `
            <div class="text-xs text-slate-900 space-y-1 max-w-[230px]">
              <div class="font-extrabold text-blue-700">🚉 ${this._escapeHtml(p.name)} (${this._escapeHtml(p.code)})</div>
              <div class="text-[11px] text-slate-600">${this._escapeHtml(p.city)} • ${p.platforms || 2} Platforms</div>
              <div class="text-[10px] text-slate-500">${this._escapeHtml(p.railway_line || '')}</div>
              ${crowdHtml}
            </div>
          `
        );
      });
      this.map.on('mouseenter', 'punjab-stations-layer', () => { this.map.getCanvas().style.cursor = 'pointer'; });
      this.map.on('mouseleave', 'punjab-stations-layer', () => { this.map.getCanvas().style.cursor = ''; });
    }
  }

  _renderPunjabNetworkLayers() {
    if (!this.map || !this.punjabNetwork) return;

    const trackSrc = this.map.getSource('railway-tracks');
    if (trackSrc) {
      const features = (this.punjabNetwork.tracks || []).map((t) => ({
        type: 'Feature',
        properties: { id: t.id, name: t.name },
        geometry: {
          type: 'LineString',
          coordinates: (t.coords || []).map(([lat, lon]) => [lon, lat]),
        },
      }));
      trackSrc.setData({ type: 'FeatureCollection', features });
    }

    const stSrc = this.map.getSource('punjab-stations');
    if (stSrc) {
      const stFeatures = (this.punjabNetwork.stations || []).map((s) => ({
        type: 'Feature',
        properties: {
          code: s.code,
          name: s.name,
          city: s.city,
          platforms: s.platforms,
          railway_line: s.railway_line,
        },
        geometry: {
          type: 'Point',
          coordinates: [s.longitude, s.latitude],
        },
      }));
      stSrc.setData({ type: 'FeatureCollection', features: stFeatures });
    }

    const crSrc = this.map.getSource('punjab-crossings');
    if (crSrc) {
      const crFeatures = (this.punjabNetwork.crossings || []).map((c) => ({
        type: 'Feature',
        properties: {
          id: c.id,
          local_name: c.local_name,
          official_lc_no: c.official_lc_no || 'LC',
          city: c.city,
          status: c.status,
        },
        geometry: {
          type: 'Point',
          coordinates: [c.longitude, c.latitude],
        },
      }));
      crSrc.setData({ type: 'FeatureCollection', features: crFeatures });
    }

    if (this.map.getLayer('punjab-crossings-layer')) {
      this.map.setLayoutProperty('punjab-crossings-layer', 'visibility', this.showCrossings ? 'visible' : 'none');
    }
  }

  async loadCityTopology(city) {
    this.selectedCity = city;
    this.stateManager.reset();
    this._clearTrainMarkers();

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
          zoom: 12.6,
          pitch: 0,
          bearing: 0,
          speed: 1.4,
        });
        if (this.map.isStyleLoaded()) {
          this._renderCityExtras(topo);
        }
      }

      this._populateQuickSelectors(topo);
    } catch (err) {
      console.error('Failed loading topology:', err);
      this._showBanner('error', `Failed to load railway topology for ${city}.`);
    }
  }

  _renderCityExtras(topo) {
    this._renderLandmarkMarkers(topo.landmarks || []);
  }

  _renderLandmarkMarkers(landmarks) {
    for (const m of this.landmarkMarkers) m.remove();
    this.landmarkMarkers = [];
    if (!this.map || !this.showLandmarks) return;

    for (const lm of landmarks) {
      const el = document.createElement('div');
      el.className = 'cursor-pointer select-none';
      el.innerHTML = `
        <div class="w-6 h-6 rounded-full bg-white/95 border border-indigo-500 flex items-center justify-center text-xs shadow-md" title="${this._escapeHtml(lm.name)}">
          ${lm.icon || '📍'}
        </div>
      `;
      const popup = new maplibregl.Popup({ offset: 12, closeButton: true }).setHTML(`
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

    this._setConnectionPill('connecting', 'Connecting...');

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        this._setConnectionPill('live', 'Live Stream');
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
        this._setConnectionPill('reconnecting', 'Reconnecting...');
        this._startPollingFallback();
        if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
        this.wsReconnectTimer = setTimeout(() => {
          if (!this.isPaused) this.connectStream();
        }, 4000);
      };

      ws.onerror = () => {
        this._setConnectionPill('reconnecting', 'Reconnecting...');
      };
    } catch (_) {
      this._startPollingFallback();
    }
  }

  _startPollingFallback() {
    if (this.pollFallbackTimer) return;
    const poll = async () => {
      if (this.isPaused) return;
      try {
        const data = await this._fetchJson(`/apis/admin/map/live?city=${encodeURIComponent(this.selectedCity)}`);
        this._handleTelemetryPayload(data);
        this._setConnectionPill('polling', 'Live Polling');
      } catch (_) {
        this._showBanner('error', 'Live data connection lost. Retrying...');
      }
    };
    poll();
    this.pollFallbackTimer = setInterval(poll, this.pollIntervalSec * 1000);
  }

  _handleTelemetryPayload(payload) {
    const nowSec = Date.now() / 1000;
    const cityTracks = this.topology?.tracks || this.punjabNetwork?.tracks || [];
    const rawTrains = payload.trains || [];
    const crowdItems = payload.crowd || [];
    const health = payload.feed_health || {};

    if (health.train_feed_status === 'unavailable') {
      this._showBanner('warn', 'Live location temporarily unavailable');
    } else if (health.crowd_feed_status === 'unavailable') {
      this._showBanner('warn', 'Crowd data unavailable — stations shown in gray');
    } else {
      this._clearWarningBannerIfNoErrors();
    }

    let normalizedTrains = [];
    if (rawTrains.length > 0) {
      normalizedTrains = this.stateManager.processBatch(rawTrains, nowSec, cityTracks);
    } else if (health.train_feed_status === 'unavailable') {
      normalizedTrains = this.stateManager.getAllNormalizedTrains().map((t) => ({
        ...t,
        telemetryAlert: 'Showing last known location',
      }));
    }

    this.latestTrains = normalizedTrains;
    this.latestCrowd = crowdItems;

    if (!this.selectedTrainNumber && normalizedTrains.length > 0) {
      this.selectedTrainNumber = normalizedTrains[0].trainNumber;
    }

    this._syncTrainMarkers(normalizedTrains);
    this._renderCrowdLayer(crowdItems);
    this._updateSelectedTrainRouteHighlight();
    this._populateTrainJumpSelect();

    const syncLabel = document.getElementById('mapLastUpdate');
    if (syncLabel) syncLabel.textContent = new Date().toLocaleTimeString('en-IN');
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
        el.innerHTML = this._buildSmallTrainIconHtml(tr, isSelected);
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          this.selectTrain(tr.trainNumber, false);
          this._openTrainPopup(tr, entry?.currentLngLat || lngLat);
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
        entry.el.innerHTML = this._buildSmallTrainIconHtml(tr, isSelected);
      }

      if (this.showRawGps && tr.rawLocation) {
        const rawLngLat = [tr.rawLocation.longitude, tr.rawLocation.latitude];
        let rawEntry = this.rawGpsMarkers.get(tr.trainNumber);
        if (!rawEntry) {
          const rawEl = document.createElement('div');
          rawEl.innerHTML = `<div class="w-2 h-2 rounded-full bg-rose-500 border border-white shadow"></div>`;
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

  _buildSmallTrainIconHtml(tr, isSelected) {
    const ring = isSelected ? 'ring-2 ring-amber-400 scale-110' : '';
    const fill = tr.locationUncertain ? '#d97706' : '#dc2626';
    const rot = Math.round(tr.bearingDeg || 0);

    // Compact locomotive SVG icon aligned with track direction + small badge
    return `
      <div class="flex flex-col items-center">
        <div class="w-7 h-7 rounded-full bg-white border-2 border-slate-900 shadow-lg flex items-center justify-center ${ring}" style="transform: rotate(${rot}deg);" title="#${this._escapeHtml(tr.trainNumber)} ${this._escapeHtml(tr.trainName)}">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="${fill}">
            <path d="M12 2L17 7V19C17 20.1 16.1 21 15 21H9C7.9 21 7 20.1 7 19V7L12 2ZM9.5 9V13H14.5V9H9.5ZM10 17.5C10.8 17.5 11.5 16.8 11.5 16C11.5 15.2 10.8 14.5 10 14.5C9.2 14.5 8.5 15.2 8.5 16C8.5 16.8 9.2 17.5 10 17.5ZM14 17.5C14.8 17.5 15.5 16.8 15.5 16C15.5 15.2 14.8 14.5 14 14.5C13.2 14.5 12.5 15.2 12.5 16C12.5 16.8 13.2 17.5 14 17.5Z"/>
          </svg>
        </div>
        <span class="mt-0.5 px-1.5 py-0.5 rounded bg-slate-900/90 text-white font-mono font-bold text-[9px] shadow whitespace-nowrap">
          🚆 ${this._escapeHtml(tr.trainNumber)} • ${Math.round(tr.speedKmh)} km/h
        </span>
      </div>
    `;
  }

  _openTrainPopup(tr, lngLat) {
    const pos = tr.trackLocation || tr.filteredLocation;
    const html = `
      <div class="text-xs text-slate-900 space-y-1 max-w-[240px]">
        <div class="font-extrabold text-red-700">🚆 #${this._escapeHtml(tr.trainNumber)} • ${this._escapeHtml(tr.trainName)}</div>
        <div class="text-[11px]"><span class="font-semibold">Status:</span> ${this._escapeHtml(tr.routeStatus)}</div>
        <div class="text-[11px]"><span class="font-semibold">Speed / Dir:</span> ${tr.speedKmh} km/h • ${this._escapeHtml(tr.directionLabel)}</div>
        <div class="text-[11px]"><span class="font-semibold">Nearest:</span> ${this._escapeHtml(tr.currentStation)}</div>
        <div class="text-[11px]"><span class="font-semibold">Next:</span> ${this._escapeHtml(tr.nextStation)}</div>
        <div class="text-[10px] text-slate-500">Kalman Snap: ${tr.trackDistanceMeters ?? '--'}m • Updated ${new Date(tr.lastUpdatedAt).toLocaleTimeString('en-IN')}</div>
        ${pos ? `<div class="text-[10px] font-mono text-slate-500">${pos.latitude.toFixed(5)}, ${pos.longitude.toFixed(5)}</div>` : ''}
      </div>
    `;
    this._openPopup(lngLat, html);
  }

  _openPopup(lngLat, html) {
    if (!this.map) return;
    if (this.activePopup) {
      this.activePopup.remove();
    }
    this.activePopup = new maplibregl.Popup({ offset: 14, closeButton: true })
      .setLngLat(lngLat)
      .setHTML(html)
      .addTo(this.map);
  }

  _startAnimationLoop() {
    const step = () => {
      for (const entry of this.trainMarkers.values()) {
        const cur = entry.currentLngLat;
        const tgt = entry.targetLngLat;
        const dx = tgt[0] - cur[0];
        const dy = tgt[1] - cur[1];
        if (Math.abs(dx) > 1e-7 || Math.abs(dy) > 1e-7) {
          cur[0] += dx * 0.16;
          cur[1] += dy * 0.16;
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
  }

  // ==========================================================================
  // Quick Selectors, Zoom & Map Controls
  // ==========================================================================

  _populateQuickSelectors(topo) {
    const stSel = document.getElementById('mapStationJumpSelect');
    if (stSel) {
      const stations = topo?.stations || [];
      stSel.innerHTML =
        `<option value="">Jump to Station...</option>` +
        stations
          .map((s) => `<option value="${this._escapeHtml(s.code)}">${this._escapeHtml(s.name)} (${this._escapeHtml(s.code)})</option>`)
          .join('');
    }
    this._populateTrainJumpSelect();
  }

  _populateTrainJumpSelect() {
    const trSel = document.getElementById('mapTrainJumpSelect');
    if (!trSel) return;
    trSel.innerHTML =
      `<option value="">Focus Train...</option>` +
      this.latestTrains
        .map((t) => `<option value="${this._escapeHtml(t.trainNumber)}" ${t.trainNumber === this.selectedTrainNumber ? 'selected' : ''}>#${this._escapeHtml(t.trainNumber)} ${this._escapeHtml(t.trainName)}</option>`)
        .join('');
  }

  selectTrain(trainNumber, centerMap = true) {
    this.selectedTrainNumber = String(trainNumber);
    this._syncTrainMarkers(this.latestTrains);
    this._updateSelectedTrainRouteHighlight();
    if (centerMap) {
      this.centerOnSelectedTrain();
    }
  }

  centerOnSelectedTrain() {
    const tr = this.latestTrains.find((t) => t.trainNumber === this.selectedTrainNumber);
    const pos = tr?.trackLocation || tr?.filteredLocation;
    if (pos && this.map) {
      this.map.flyTo({ center: [pos.longitude, pos.latitude], zoom: 14.2, pitch: 0, bearing: 0, speed: 1.4 });
    }
  }

  centerOnCity() {
    if (this.topology?.center && this.map) {
      this.map.flyTo({
        center: [this.topology.center.longitude, this.topology.center.latitude],
        zoom: 12.6,
        pitch: 0,
        bearing: 0,
        speed: 1.3,
      });
    }
  }

  zoomFullPunjab() {
    if (!this.map) return;
    this.map.flyTo({
      center: [75.3412, 31.1471],
      zoom: 7.4,
      pitch: 0,
      bearing: 0,
      speed: 1.3,
    });
  }

  togglePause() {
    this.isPaused = !this.isPaused;
    const btn = document.getElementById('mapPauseBtn');
    if (btn) {
      btn.innerHTML = this.isPaused ? '<span>▶</span><span>Resume</span>' : '<span>⏸</span><span>Pause</span>';
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ action: this.isPaused ? 'pause' : 'resume' }));
    } else if (!this.isPaused) {
      this.connectStream();
    }
  }

  setMapStyle(styleName) {
    this.mapStyle = styleName === 'night' ? 'night' : 'main';
    if (!this.map) return;
    this.map.setStyle(this._buildTomTomStyle(this.mapStyle));
    this.map.once('styledata', async () => {
      await this._registerMapIcons();
      this._setupGeoJsonLayers();
      if (this.punjabNetwork) this._renderPunjabNetworkLayers();
      if (this.topology) this._renderCityExtras(this.topology);
      if (this.latestCrowd.length > 0) this._renderCrowdLayer(this.latestCrowd);
      this._updateSelectedTrainRouteHighlight();
    });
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

    document.getElementById('mapStationJumpSelect')?.addEventListener('change', (e) => {
      const code = e.target.value;
      if (!code || !this.map) return;
      const st = (this.topology?.stations || []).find((s) => s.code === code);
      if (st) {
        this.map.flyTo({ center: [st.longitude, st.latitude], zoom: 14.5, pitch: 0, bearing: 0 });
      }
    });

    document.getElementById('mapTrainJumpSelect')?.addEventListener('change', (e) => {
      if (e.target.value) this.selectTrain(e.target.value, true);
    });

    document.getElementById('mapIntervalSelect')?.addEventListener('change', (e) => {
      this.pollIntervalSec = Math.max(2, parseInt(e.target.value, 10) || 5);
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ action: 'set_interval', interval: this.pollIntervalSec }));
      }
    });

    document.getElementById('mapStyleSelect')?.addEventListener('change', (e) => {
      this.setMapStyle(e.target.value);
    });

    document.getElementById('mapToggleTraffic')?.addEventListener('change', (e) => {
      this.showTraffic = e.target.checked;
      if (this.map && this.map.getLayer('tomtom-traffic-layer')) {
        this.map.setLayoutProperty('tomtom-traffic-layer', 'visibility', this.showTraffic ? 'visible' : 'none');
      }
    });

    document.getElementById('mapToggleCrossings')?.addEventListener('change', (e) => {
      this.showCrossings = e.target.checked;
      if (this.map && this.map.getLayer('punjab-crossings-layer')) {
        this.map.setLayoutProperty('punjab-crossings-layer', 'visibility', this.showCrossings ? 'visible' : 'none');
      }
    });

    document.getElementById('mapToggleLandmarks')?.addEventListener('change', (e) => {
      this.showLandmarks = e.target.checked;
      if (this.topology) this._renderLandmarkMarkers(this.topology.landmarks || []);
    });
  }

  _clearTrainMarkers() {
    for (const entry of this.trainMarkers.values()) entry.marker.remove();
    this.trainMarkers.clear();
    for (const m of this.rawGpsMarkers.values()) m.remove();
    this.rawGpsMarkers.clear();
  }

  _renderTomTomHealthBanner(status, message) {
    const el = document.getElementById('tomtomKeyStatusBadge');
    if (el) {
      if (status === 'ok') {
        el.textContent = 'TomTom Light + Traffic: Active';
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
        ? 'px-4 py-2 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-200 text-xs font-semibold'
        : 'px-4 py-2 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs font-semibold';
    banner.innerHTML = `<span>⚠️ ${this._escapeHtml(message)}</span>`;
  }

  _clearWarningBannerIfNoErrors() {
    const banner = document.getElementById('mapFallbackBanner');
    if (banner && !this.tileErrorDetected) {
      banner.classList.add('hidden');
    } else if (banner && this.tomtomAlertMessage) {
      this._showBanner('warn', this.tomtomAlertMessage);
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
