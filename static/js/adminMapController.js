/**
 * Admin Crossing Map Controller (Mapbox 3D + TomTom Traffic + Fallback)
 *
 * Features:
 * - True 3D Mapbox Engine ('mapbox-3d' Standard 3D, Streets 3D, Navigation 3D, Satellite 3D)
 * - Open-source fallback ('voyager', TomTom Light 'main', Dark 'night', Google 'google')
 * - TomTom Live Road Traffic Flow ('relative0') + Station Crowd Halos
 * - Moving / Bouncing Traffic Annotation Pins on every Red Traffic Circle
 * - Custom Phatak (/static/images/phatak_gate.png), Station (/static/images/old_station.png),
 *   and Direction-Facing Express Train (/static/images/old_train.svg) icons
 * - Auto-fit Phataks inside MapView, defaulting to Dhariwal
 */

import { TrainStateManager } from './railway/trainStateManager.js';
import { projectPointOntoSegment } from './railway/geoUtils.js';
import { GoogleTomTomMapEngine } from './googleTomTomMap.js';

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function loadTransparentPngIcon(map, id, imageUrl, size = 84) {
  return new Promise((resolve) => {
    if (map.hasImage(id)) {
      resolve();
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const pad = 6;

        // Render pure transparent PNG with crisp subtle drop-shadow (no white box)
        ctx.save();
        ctx.shadowColor = 'rgba(15, 23, 42, 0.45)';
        ctx.shadowBlur = 5;
        ctx.shadowOffsetY = 2;
        ctx.drawImage(img, pad, pad, size - pad * 2, size - pad * 2);
        ctx.restore();

        const imageData = ctx.getImageData(0, 0, size, size);
        if (!map.hasImage(id)) {
          map.addImage(id, imageData, { pixelRatio: 2 });
        }
      } catch (e) {
        console.warn(`Failed loading transparent map icon ${id}:`, e);
      }
      resolve();
    };
    img.onerror = () => resolve();
    img.src = imageUrl;
  });
}

const OBSERVER_HORIZONTAL_M = 200.0;
const OBSERVER_ALTITUDE_M = 30.48; // ~100 ft above ground
const OBSERVER_SLANT_M = Math.hypot(OBSERVER_HORIZONTAL_M, OBSERVER_ALTITUDE_M); // ~202.31m
const OBSERVER_PITCH_DEG = 81.0; // ~9° downward angle below horizon
const IST_11AM_SUN_AZIMUTH = 135.0; // East-Southeast -> shadows toward West-Northwest
const IST_11AM_SUN_ALTITUDE = 45.0; // 45° above horizon (Mapbox polar angle from zenith)
const IST_11AM_SUN_COLOR = '#FFF4E0';

function shortestAngleDeltaDeg(fromDeg, toDeg) {
  return ((((toDeg - fromDeg) % 360) + 540) % 360) - 180;
}

export class AdminRailwayMapController {
  constructor(options = {}) {
    this.getToken = options.getToken || (() => localStorage.getItem('phatak_admin_token'));
    this.onUnauthorized = options.onUnauthorized || (() => {});

    this.stateManager = new TrainStateManager();
    this.map = null;
    this.glLib = null;
    this.isUsingMapboxGl = false;
    this.googleEngine = null;
    this.activeEngine = 'maplibre'; // 'mapbox' | 'maplibre' | 'google'
    this.mapInitialized = false;

    this.googleMapsApiKey = '';
    this.googleMapsConfigured = false;
    this.googleAlertMessage = null;
    this.mapboxAccessToken = '';
    this.mapboxConfigured = false;
    this.mapboxAlertMessage = null;

    this.is3D = false;
    this.followTrainCamera = false;
    this._isFlyingToObserver = false;
    this.cameraFollowBearing = 0;
    this.mapStyle = 'mapbox-light'; // 'mapbox-light' | 'positron' | 'mapbox-3d' | 'mapbox-streets' | 'mapbox-nav' | 'mapbox-satellite' | 'voyager' | 'main' | 'night' | 'google'
    this.selectedCity = 'Dhariwal';
    this.pollIntervalSec = 2;
    this.isPaused = false;
    this.showTraffic = true;
    this.showLandmarks = true;
    this.showCrossings = true;
    this.statusFilters = new Set(['OPEN', 'CLOSING_SOON', 'CLOSED', 'UNAVAILABLE']);

    this.punjabNetwork = null;
    this.showFullPunjab = false;
    this.topology = null;
    this.totalDatasetTracks = 1005;
    this.loadedTrackIds = new Set();
    this.loadedTrackFeatures = new Map(); // trackId -> { feature, lodRank }
    this.loadedTrackCoverage = []; // Array of { minLat, minLng, maxLat, maxLng, lodRank }
    this.fullStateTracksLodRank = -1;
    this._warmTrackCache = null; // Background off-map cache of Punjab LOD tracks for instant 0ms zoom-out
    this._warmCachePromise = null;
    this._trackFetchDebounceTimer = null;
    this._wsConnectTimeout = null;
    this._isFetchingProgressiveTracks = false;
    this._pendingTrackFetch = false;
    this.latestTrains = [];
    this.latestCrowd = [];
    this.latestCrossingsLive = new Map();
    this.selectedTrainNumber = null;

    // Continuous 60fps linear time-based interpolation per train + city & Phatak live markers
    this.trainMarkers = new Map();
    this.stationMarkers = [];
    this.crossingMarkerMap = new Map();
    this.landmarkMarkers = [];
    this.trafficAnnotationMarkers = [];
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
      this.resize();
      return;
    }

    this.mapInitialized = true;
    this._bindToolbarEvents();
    await this._loadConfig();
    await this._initActiveEngine();

    // Load ONLY default city (Dhariwal) on login — All Punjab stays off unless Full Punjab is clicked
    await this.loadCityTopology(this.selectedCity);

    this.connectStream();
    this._startAnimationLoop();
  }

  destroy() {
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
    if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
    if (this._wsConnectTimeout) clearTimeout(this._wsConnectTimeout);
    if (this.pollFallbackTimer) clearInterval(this.pollFallbackTimer);
    if (this._trackFetchDebounceTimer) clearTimeout(this._trackFetchDebounceTimer);
    if (this.animFrameId) cancelAnimationFrame(this.animFrameId);
    if (this.googleEngine) {
      this.googleEngine.destroy();
      this.googleEngine = null;
    }
    if (this.map) {
      this._clearTrainMarkers();
      this._clearTrafficAnnotationMarkers();
      this._clearCityDomMarkers();
      for (const m of this.landmarkMarkers) m.remove();
      this.landmarkMarkers = [];
      try { this.map.remove(); } catch (_) {}
      this.map = null;
    }
  }

  zoomIn() {
    if (this.activeEngine === 'google') {
      this.googleEngine?.zoomIn();
    } else {
      this.map?.zoomIn();
    }
  }

  zoomOut() {
    if (this.activeEngine === 'google') {
      this.googleEngine?.zoomOut();
    } else {
      this.map?.zoomOut();
    }
  }

  resize() {
    setTimeout(() => {
      if (this.activeEngine === 'google') {
        this.googleEngine?.resize();
      } else if (this.map) {
        this.map.resize();
      }
    }, 80);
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
      this.selectedCity = cfg.default_city || 'Dhariwal';
      this.pollIntervalSec = cfg.poll_interval_seconds || 2;
      this.mapboxAccessToken = (cfg.mapbox_access_token || '').trim();
      this.mapboxConfigured = Boolean(cfg.mapbox_configured);
      this.googleMapsApiKey = (cfg.google_maps_api_key || '').trim();
      this.googleMapsConfigured = Boolean(cfg.google_maps_configured && this.googleMapsApiKey);
      this.mapStyle =
        cfg.default_style ||
        (this.mapboxConfigured ? 'mapbox-light' : this.googleMapsConfigured ? 'google' : 'positron');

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

  async _initActiveEngine() {
    if (this.mapStyle.startsWith('mapbox-') && !this.mapboxConfigured) {
      this._fallbackFromMapboxFailure(
        'MAPBOX_ACCESS_TOKEN not configured on server. Showing Crisp Street + TomTom Traffic.',
        false
      );
    } else if (this.mapStyle === 'google') {
      if (!this.googleMapsConfigured) {
        this._fallbackFromGoogleFailure(
          'GOOGLE_MAPS_API_KEY not configured on server (or Maps JavaScript API not enabled). Showing Crisp Street + TomTom Traffic.',
          false
        );
        return;
      }
      const ok = await this._initGoogleEngine();
      if (ok) return;
    }
    this._initMapLibre();
  }

  async _initGoogleEngine() {
    this._teardownMapLibre();
    const container = document.getElementById('tomtomRailwayMap');
    if (container) container.innerHTML = '';

    const center = this.topology?.center || { latitude: 30.91225, longitude: 75.84938 };
    this.activeEngine = 'google';
    this.googleEngine = new GoogleTomTomMapEngine('tomtomRailwayMap', {
      getToken: () => this.getToken(),
      showTraffic: this.showTraffic,
      showCrossings: this.showCrossings,
      showLandmarks: this.showLandmarks,
      onSelectTrain: (tr, lat, lng) => {
        this.selectTrain(tr.trainNumber, false);
        if (lat != null && lng != null) {
          this.googleEngine?.openTrainInfoPopup?.(tr, lat, lng);
        }
      },
    });

    try {
      await this.googleEngine.init(
        this.googleMapsApiKey,
        center.latitude,
        center.longitude,
        () => {
          this._fallbackFromGoogleFailure(
            'Google Maps API key rejected (Maps JavaScript API not activated or restricted). Switched to Crisp Street + TomTom Traffic.'
          );
        }
      );
      this.googleAlertMessage = null;
      this._clearWarningBannerIfNoErrors();
      this._rehydrateActiveEngine();
      return true;
    } catch (err) {
      console.error('Google Maps init failed:', err);
      this._fallbackFromGoogleFailure(
        `Google Maps unavailable (${err?.message || 'load failed'}). Switched to Crisp Street + TomTom Traffic.`
      );
      return false;
    }
  }

  _teardownMapLibre() {
    this._clearTrainMarkers();
    this._clearTrafficAnnotationMarkers();
    this._clearCityDomMarkers();
    for (const m of this.landmarkMarkers) m.remove();
    this.landmarkMarkers = [];
    if (this.activePopup) {
      try { this.activePopup.remove(); } catch (_) {}
      this.activePopup = null;
    }
    if (this.map) {
      try { this.map.remove(); } catch (_) {}
      this.map = null;
    }
  }

  _teardownGoogleEngine() {
    if (this.googleEngine) {
      try { this.googleEngine.destroy(); } catch (_) {}
      this.googleEngine = null;
    }
  }

  _fallbackFromGoogleFailure(message, initMapLibreNow = true) {
    this._teardownGoogleEngine();
    this.googleAlertMessage = message;
    this.mapStyle = 'positron';
    this.activeEngine = 'maplibre';
    const styleSelect = document.getElementById('mapStyleSelect');
    if (styleSelect) styleSelect.value = 'positron';
    this._showBanner('warn', message);
    if (initMapLibreNow) {
      this._initMapLibre();
    }
  }

  _fallbackFromMapboxFailure(message, reloadStyleNow = true) {
    this.mapboxAlertMessage = message;
    this.mapStyle = 'positron';
    const styleSelect = document.getElementById('mapStyleSelect');
    if (styleSelect) styleSelect.value = 'positron';
    this._showBanner('warn', message);
    if (reloadStyleNow && this.map) {
      this.setMapStyle('positron');
    }
  }

  _rehydrateActiveEngine() {
    if (this.activeEngine === 'google' && this.googleEngine) {
      if (this.punjabNetwork) this.googleEngine.renderPunjabNetwork(this.punjabNetwork);
      if (this.topology) this.googleEngine.renderLandmarks(this.topology.landmarks || []);
      if (this.latestCrowd.length > 0) this.googleEngine.renderCrowdCircles(this.latestCrowd);
      if (this.latestTrains.length > 0) {
        this.googleEngine.syncTrains(
          this.latestTrains,
          (tr, isSel) => this._buildTrainPhotoMarkerHtml(tr, isSel ?? tr.trainNumber === this.selectedTrainNumber),
          this.pollIntervalSec
        );
      }
      this._updateSelectedTrainRouteHighlight();
    }
  }

  async _loadFullPunjabNetwork() {
    if (this.punjabNetwork) {
      if (this.showFullPunjab) this._renderActiveScopeLayers();
      return;
    }
    try {
      const net = await this._fetchJson('/apis/admin/map/punjab-network');
      this.punjabNetwork = net;
      if (this.showFullPunjab) {
        if (this.activeEngine === 'google' && this.googleEngine) {
          this.googleEngine.renderPunjabNetwork(net);
        } else {
          this._renderActiveScopeLayers();
        }
      }
    } catch (err) {
      console.error('Failed loading full Punjab network:', err);
    }
  }

  _initMapLibre() {
    this._teardownGoogleEngine();
    this._teardownMapLibre();
    const container = document.getElementById('tomtomRailwayMap');
    if (!container) return;
    container.innerHTML = '';

    const canUseMapboxGl =
      this.mapStyle.startsWith('mapbox-') &&
      this.mapboxConfigured &&
      Boolean(this.mapboxAccessToken) &&
      typeof mapboxgl !== 'undefined';

    const gl = canUseMapboxGl ? mapboxgl : typeof maplibregl !== 'undefined' ? maplibregl : null;
    if (!gl) {
      this._showBanner('error', 'Map renderer failed to load (check CDN connectivity).');
      return;
    }

    this.glLib = gl;
    this.isUsingMapboxGl = canUseMapboxGl;
    this.activeEngine = canUseMapboxGl ? 'mapbox' : 'maplibre';

    if (canUseMapboxGl) {
      mapboxgl.accessToken = this.mapboxAccessToken;
    }

    const token = this.getToken();
    const initCenter = this.topology?.center
      ? [this.topology.center.longitude, this.topology.center.latitude]
      : [75.32408, 31.95157];

    // Cinematic 3D perspective camera (supports up to 85° pitch for 81° observer rail view)
    this.map = new gl.Map({
      container: 'tomtomRailwayMap',
      style: this._buildMapStyle(this.mapStyle),
      center: initCenter,
      zoom: 13.4,
      pitch: this.is3D ? OBSERVER_PITCH_DEG : 0,
      bearing: this.is3D ? -16 : 0,
      minPitch: 0,
      maxPitch: 85,
      pitchWithRotate: true,
      dragRotate: true,
      touchPitch: true,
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

    this.map.on('style.load', async () => {
      await this._applyPostStyleLoadLayers();
    });

    this.map.on('load', async () => {
      this._renderActiveScopeLayers();
      if (this.topology) {
        this._renderCityExtras(this.topology);
      }
      this._scheduleProgressiveTrackLoad(150);
    });

    this.map.on('zoom', () => this._scheduleProgressiveTrackLoad(180, true));
    this.map.on('move', () => this._scheduleProgressiveTrackLoad(220, true));
    this.map.on('moveend', () => this._scheduleProgressiveTrackLoad(120, false));
    this.map.on('zoomend', () => this._scheduleProgressiveTrackLoad(120, false));

    // Pause camera auto-follow gracefully when user manually pans/zooms/orbits
    const pauseFollowOnGesture = (ev) => {
      if (ev?.originalEvent && this.followTrainCamera) {
        this._setFollowTrainActive(false);
      }
    };
    this.map.on('dragstart', pauseFollowOnGesture);
    this.map.on('wheel', pauseFollowOnGesture);
    this.map.on('rotatestart', pauseFollowOnGesture);
    this.map.on('pitchstart', pauseFollowOnGesture);

    this.map.on('error', (e) => {
      const msg = String(e?.error?.message || '');
      if (this.mapStyle.startsWith('mapbox-') && (msg.includes('401') || msg.includes('403') || msg.includes('503') || msg.includes('access token'))) {
        this._fallbackFromMapboxFailure(
          'Mapbox 3D tiles unavailable (check MAPBOX_ACCESS_TOKEN in Phatak Env). Switched to Crisp Street + TomTom Traffic.'
        );
        return;
      }
      if (msg.includes('401')) {
        this._renderTomTomHealthBanner('invalid_key', 'Invalid or expired TomTom API key. Railway corridor overlay remains active.');
      } else if (msg.includes('503')) {
        this._renderTomTomHealthBanner('missing_key', 'TOMTOM_API_KEY not configured on server. Railway corridor overlay active.');
      } else if (e?.sourceId === 'tomtom-raster-tiles') {
        this._renderTomTomHealthBanner('error', 'TomTom map tiles unavailable — displaying street & railway overlay.');
      }
    });
  }

  async _applyPostStyleLoadLayers() {
    if (!this.map) return;
    if (this.isUsingMapboxGl) {
      this._enableMapbox3DScene();
      this._ensureTomTomTrafficOverlay();
    }
    await this._registerMapIcons();
    this._setupGeoJsonLayers();
    this._renderActiveScopeLayers();
    if (this.topology) {
      this._renderCityExtras(this.topology);
      if (!this.showFullPunjab) this.fitPhataksInView();
    }
    if (this.latestCrowd.length > 0) {
      this._renderCrowdLayer(this.latestCrowd);
    }
    if (this.latestCrossingsLive.size > 0) {
      this._renderCrossingTrafficDots(Array.from(this.latestCrossingsLive.values()));
    }
    if (this.latestTrains.length > 0) {
      this._syncTrainMarkers(this.latestTrains);
      this._updateSelectedTrainRouteHighlight();
    }
  }

  _enableMapbox3DScene() {
    if (!this.map || !this.isUsingMapboxGl) return;

    // 1. Warm 11:00 AM IST atmospheric sky & horizon fog
    try {
      this.map.setFog({
        range: [0.8, 12],
        color: IST_11AM_SUN_COLOR,
        'horizon-blend': 0.11,
        'high-color': '#93C5FD',
        'space-color': '#60A5FA',
        'star-intensity': 0.0,
      });
    } catch (_) {}

    // 2. 11:00 AM IST directional sunlight (azimuth 135° ESE, altitude 45° -> WNW shadows)
    try {
      if (typeof this.map.setLights === 'function') {
        this.map.setLights([
          {
            id: 'ist-11am-ambient',
            type: 'ambient',
            properties: {
              color: IST_11AM_SUN_COLOR,
              intensity: 0.42,
            },
          },
          {
            id: 'ist-11am-sun',
            type: 'directional',
            properties: {
              color: IST_11AM_SUN_COLOR,
              intensity: 0.92,
              direction: [IST_11AM_SUN_AZIMUTH, IST_11AM_SUN_ALTITUDE],
              'cast-shadows': true,
              'shadow-intensity': 0.65,
            },
          },
        ]);
      } else if (typeof this.map.setLight === 'function') {
        this.map.setLight({
          anchor: 'map',
          color: IST_11AM_SUN_COLOR,
          intensity: 0.78,
          position: [1.5, IST_11AM_SUN_AZIMUTH, IST_11AM_SUN_ALTITUDE],
        });
      }
    } catch (_) {
      try {
        this.map.setLight({
          anchor: 'map',
          color: IST_11AM_SUN_COLOR,
          intensity: 0.78,
          position: [1.5, IST_11AM_SUN_AZIMUTH, IST_11AM_SUN_ALTITUDE],
        });
      } catch (_) {}
    }

    if (this.mapStyle === 'mapbox-3d') {
      try {
        this.map.setConfigProperty('basemap', 'lightPreset', 'day');
        this.map.setConfigProperty('basemap', 'show3dObjects', true);
      } catch (_) {}
      return;
    }

    // 3. Atmospheric sky layer visible at low ~9° horizon look angle (81° pitch)
    if (!this.map.getLayer('ist-atmosphere-sky')) {
      try {
        this.map.addLayer({
          id: 'ist-atmosphere-sky',
          type: 'sky',
          paint: {
            'sky-type': 'atmosphere',
            'sky-atmosphere-sun': [IST_11AM_SUN_AZIMUTH, IST_11AM_SUN_ALTITUDE],
            'sky-atmosphere-sun-intensity': 12,
            'sky-atmosphere-halo-color': IST_11AM_SUN_COLOR,
          },
        });
      } catch (_) {}
    }

    // 4. Add 3D Extruded Buildings on classic Mapbox styles (with realistic height depth & directional shading)
    if (this.map.getSource('composite') && !this.map.getLayer('mapbox-3d-buildings')) {
      try {
        this.map.addLayer({
          id: 'mapbox-3d-buildings',
          source: 'composite',
          'source-layer': 'building',
          filter: ['==', 'extrude', 'true'],
          type: 'fill-extrusion',
          minzoom: 12,
          paint: {
            'fill-extrusion-color': this.mapStyle === 'mapbox-light' ? '#e2e8f0' : this.mapStyle === 'mapbox-satellite' ? '#e2e8f0' : '#cbd5e1',
            'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 12, 0, 14, ['get', 'height']],
            'fill-extrusion-base': ['interpolate', ['linear'], ['zoom'], 12, 0, 14, ['get', 'min_height']],
            'fill-extrusion-opacity': this.mapStyle === 'mapbox-light' ? 0.78 : 0.84,
          },
        });
      } catch (_) {}
    }

    // 5. Realistic 3D Terrain DEM Elevation across Mapbox styles
    if (!this.map.getSource('mapbox-dem')) {
      try {
        this.map.addSource('mapbox-dem', {
          type: 'raster-dem',
          url: 'mapbox://mapbox.mapbox-terrain-dem-v1',
          tileSize: 512,
          maxzoom: 14,
        });
        this.map.setTerrain({ source: 'mapbox-dem', exaggeration: 1.25 });
      } catch (_) {}
    }
  }

  _ensureTomTomTrafficOverlay() {
    if (!this.map) return;
    const token = encodeURIComponent(this.getToken() || '');
    const isStandard = this.isUsingMapboxGl && this.mapStyle === 'mapbox-3d';

    if (this.isUsingMapboxGl) {
      if (!this.map.getSource('mapbox-traffic-src')) {
        try {
          this.map.addSource('mapbox-traffic-src', {
            type: 'vector',
            url: 'mapbox://mapbox.mapbox-traffic-v1',
          });
        } catch (_) {}
      }
      if (!this.map.getLayer('mapbox-traffic-layer') && this.map.getSource('mapbox-traffic-src')) {
        try {
          this.map.addLayer({
            id: 'mapbox-traffic-layer',
            type: 'line',
            source: 'mapbox-traffic-src',
            'source-layer': 'traffic',
            ...(isStandard ? { slot: 'middle' } : {}),
            minzoom: 8,
            maxzoom: 22,
            layout: {
              visibility: this.showTraffic ? 'visible' : 'none',
              'line-cap': 'round',
              'line-join': 'round',
            },
            paint: {
              'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.8, 15, 4.2],
              'line-color': [
                'match',
                ['get', 'congestion'],
                'low', '#22c55e',
                'moderate', '#f59e0b',
                'heavy', '#ef4444',
                'severe', '#991b1b',
                '#64748b',
              ],
              'line-opacity': 0.85,
            },
          });
        } catch (_) {}
      }
    }

    if (!this.map.getSource('tomtom-traffic-flow')) {
      this.map.addSource('tomtom-traffic-flow', {
        type: 'raster',
        tiles: [`/apis/admin/map/traffic-tiles/{z}/{x}/{y}.png?token=${token}`],
        tileSize: 256,
      });
    }
    if (!this.map.getLayer('tomtom-traffic-layer')) {
      this.map.addLayer({
        id: 'tomtom-traffic-layer',
        type: 'raster',
        source: 'tomtom-traffic-flow',
        ...(isStandard ? { slot: 'middle' } : {}),
        minzoom: 6,
        maxzoom: 20,
        layout: {
          visibility: this.showTraffic ? 'visible' : 'none',
        },
        paint: {
          'raster-opacity': 0.9,
        },
      });
    }
  }

  async _registerMapIcons() {
    if (!this.map) return;
    await Promise.all([
      loadTransparentPngIcon(this.map, 'phatak-photo-icon', '/static/images/phatak_gate.png', 84),
      loadTransparentPngIcon(this.map, 'station-photo-icon', '/static/images/old_station.png', 92),
    ]);
  }

  _buildMapStyle(styleName = 'positron') {
    if (this.mapboxConfigured && this.mapboxAccessToken && typeof mapboxgl !== 'undefined') {
      if (styleName === 'mapbox-light') return 'mapbox://styles/mapbox/light-v11';
      if (styleName === 'mapbox-3d') return 'mapbox://styles/mapbox/standard';
      if (styleName === 'mapbox-streets') return 'mapbox://styles/mapbox/streets-v12';
      if (styleName === 'mapbox-nav') return 'mapbox://styles/mapbox/navigation-day-v1';
      if (styleName === 'mapbox-satellite') return 'mapbox://styles/mapbox/satellite-streets-v12';
    }

    const isMapbox = styleName.startsWith('mapbox-');
    const isDark = styleName === 'night' || styleName === 'mapbox-satellite';
    let baseTiles;
    let attribution;

    if (isMapbox) {
      baseTiles = [`/apis/admin/map/mapbox-tiles/${styleName}/{z}/{x}/{y}.png`];
      attribution = '© Mapbox • © OpenStreetMap • Live Traffic © TomTom';
    } else if (styleName === 'positron') {
      baseTiles = [
        'https://a.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png',
        'https://b.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png',
        'https://c.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png',
      ];
      attribution = '© OpenStreetMap • © CARTO Positron • Live Traffic © TomTom';
    } else if (styleName === 'voyager') {
      baseTiles = [
        'https://a.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}@2x.png',
        'https://b.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}@2x.png',
        'https://c.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}@2x.png',
      ];
      attribution = '© OpenStreetMap • © CARTO • Live Traffic © TomTom';
    } else {
      baseTiles = [`/apis/admin/map/tiles/${styleName}/{z}/{x}/{y}.png`];
      attribution = '© TomTom Maps & Traffic • © OpenStreetMap';
    }

    return {
      version: 8,
      sources: {
        'base-map-tiles': {
          type: 'raster',
          tiles: baseTiles,
          tileSize: 256,
          attribution,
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
            'background-color': isDark ? '#0b1220' : '#f8fafc',
          },
        },
        {
          id: 'base-tiles-layer',
          type: 'raster',
          source: 'base-map-tiles',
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
            'raster-opacity': 0.92,
          },
        },
      ],
    };
  }

  _setupGeoJsonLayers() {
    if (!this.map) return;
    const isDark = this.mapStyle === 'night' || this.mapStyle === 'mapbox-satellite';
    const isStandard = this.isUsingMapboxGl && this.mapStyle === 'mapbox-3d';
    const lineSlotProps = isStandard ? { slot: 'middle' } : {};
    const symSlotProps = isStandard ? { slot: 'top' } : {};

    // 1. Unbroken Full Punjab Railway Track Network (matches mobile Xcode RailwayTrackRenderer: wide dark rail + dotted white sleepers)
    if (!this.map.getSource('railway-tracks')) {
      this.map.addSource('railway-tracks', {
        type: 'geojson',
        tolerance: 0.35,
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'railway-tracks-casing',
        type: 'line',
        source: 'railway-tracks',
        ...lineSlotProps,
        minzoom: 0,
        layout: { 'line-cap': 'butt', 'line-join': 'round' },
        paint: {
          'line-color': isDark ? '#0f172a' : '#0f172a',
          'line-width': ['interpolate', ['linear'], ['zoom'], 6, 4.8, 10, 6.8, 14, 9.6],
          'line-opacity': 0.95,
        },
      });
      this.map.addLayer({
        id: 'railway-tracks-line',
        type: 'line',
        source: 'railway-tracks',
        ...lineSlotProps,
        minzoom: 0,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': isDark ? '#38bdf8' : '#1e293b',
          'line-width': ['interpolate', ['linear'], ['zoom'], 6, 3.0, 10, 4.5, 14, 6.8],
          'line-opacity': 0.98,
        },
      });
      this.map.addLayer({
        id: 'railway-tracks-ties',
        type: 'line',
        source: 'railway-tracks',
        ...lineSlotProps,
        minzoom: 7.0,
        layout: { 'line-cap': 'butt', 'line-join': 'round' },
        paint: {
          'line-color': '#ffffff',
          'line-width': ['interpolate', ['linear'], ['zoom'], 7.0, 1.5, 11, 2.5, 14, 3.8],
          'line-dasharray': [1.25, 1.25],
          'line-opacity': 0.95,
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
        ...lineSlotProps,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#f59e0b',
          'line-width': 5.8,
          'line-opacity': 0.94,
        },
      });
    }

    // 3. Phatak Status Halo Circles (Open=Green, Close Soon=Yellow, Closed=Red, Unavailable=Gray) — NO circles on Stations!
    if (!this.map.getSource('station-crowd-halos')) {
      this.map.addSource('station-crowd-halos', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
    }
    if (!this.map.getSource('phatak-status-halos')) {
      this.map.addSource('phatak-status-halos', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'phatak-status-halo-fill',
        type: 'circle',
        source: 'phatak-status-halos',
        ...lineSlotProps,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 14, 12, 24, 16, 38],
          'circle-color': ['get', 'color_hex'],
          'circle-opacity': 0.24,
          'circle-stroke-width': 2.6,
          'circle-stroke-color': ['get', 'color_hex'],
          'circle-stroke-opacity': 0.92,
        },
      });
    }

    // 3b. Dark Grey Dots Around Each Phatak Showing Road Traffic Density & People Waiting
    if (!this.map.getSource('crossing-traffic-dots')) {
      this.map.addSource('crossing-traffic-dots', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      this.map.addLayer({
        id: 'crossing-traffic-dots-layer',
        type: 'circle',
        source: 'crossing-traffic-dots',
        ...lineSlotProps,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 2.5, 13, 4.5, 16, 6.2],
          'circle-color': '#374151',
          'circle-opacity': 0.92,
          'circle-stroke-width': 1.4,
          'circle-stroke-color': '#e2e8f0',
          'circle-stroke-opacity': 0.9,
        },
      });
    }

    // 4. All Punjab Level Crossings (Phataks) with Transparent PNG Barrier Gate Icon
    if (!this.map.getSource('punjab-crossings')) {
      this.map.addSource('punjab-crossings', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      const fontLayout = this.isUsingMapboxGl ? {} : { 'text-font': ['Open Sans Bold', 'Arial Unicode MS Bold'] };
      this.map.addLayer({
        id: 'punjab-crossings-layer',
        type: 'symbol',
        source: 'punjab-crossings',
        ...symSlotProps,
        minzoom: 6.5,
        layout: {
          'icon-image': 'phatak-photo-icon',
          'icon-size': ['interpolate', ['linear'], ['zoom'], 7, 0.45, 11, 0.72, 14, 0.92],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'text-field': ['step', ['zoom'], '', 11.2, ['get', 'short_name']],
          'text-size': 10.5,
          'text-max-width': 32,
          'text-offset': [0, 1.8],
          'text-anchor': 'top',
          'text-optional': true,
          ...fontLayout,
        },
        paint: {
          'text-color': isDark ? '#fde68a' : '#7c2d12',
          'text-halo-color': isDark ? '#0f172a' : '#ffffff',
          'text-halo-width': 2.2,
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
            <div class="text-xs text-slate-900 space-y-1.5 max-w-[235px]">
              <div class="flex items-center space-x-2">
                <img src="/static/images/phatak_gate.png" class="w-10 h-10 rounded-lg object-cover border border-amber-500 shrink-0" />
                <div>
                  <div class="font-extrabold text-amber-800 leading-tight">${this._escapeHtml(p.local_name || p.short_name)}</div>
                  <div class="text-[10px] text-slate-600">${this._escapeHtml(p.official_lc_no || '')} • ${this._escapeHtml(p.city || '')}</div>
                </div>
              </div>
              <div class="text-[11px]"><span class="font-semibold">Gate Type:</span> ${this._escapeHtml(p.status || 'Manned')}</div>
              <div class="text-[10px] text-emerald-700 font-semibold">Live TomTom Traffic Flow visible on roads</div>
            </div>
          `
        );
      });
      this.map.on('mouseenter', 'punjab-crossings-layer', () => { this.map.getCanvas().style.cursor = 'pointer'; });
      this.map.on('mouseleave', 'punjab-crossings-layer', () => { this.map.getCanvas().style.cursor = ''; });
    }

    // 5. All Punjab Railway Stations with Old Heritage Station Photo Icon
    if (!this.map.getSource('punjab-stations')) {
      this.map.addSource('punjab-stations', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      const stFontLayout = this.isUsingMapboxGl ? {} : { 'text-font': ['Open Sans Bold', 'Arial Unicode MS Bold'] };
      this.map.addLayer({
        id: 'punjab-stations-layer',
        type: 'symbol',
        source: 'punjab-stations',
        ...symSlotProps,
        minzoom: 6,
        layout: {
          'icon-image': 'station-photo-icon',
          'icon-size': ['interpolate', ['linear'], ['zoom'], 7, 0.52, 11, 0.78, 14, 0.96],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'text-field': ['step', ['zoom'], ['get', 'code'], 11.2, ['concat', ['get', 'name'], ' (', ['get', 'code'], ')']],
          'text-size': ['interpolate', ['linear'], ['zoom'], 7, 10, 12, 11.5],
          'text-max-width': 28,
          'text-offset': [0, 1.95],
          'text-anchor': 'top',
          ...stFontLayout,
        },
        paint: {
          'text-color': isDark ? '#e0f2fe' : '#0f172a',
          'text-halo-color': isDark ? '#0f172a' : '#ffffff',
          'text-halo-width': 2.2,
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
            <div class="text-xs text-slate-900 space-y-1.5 max-w-[240px]">
              <div class="flex items-center space-x-2">
                <img src="/static/images/old_station.png" class="w-10 h-10 rounded-lg object-cover border border-sky-500 shrink-0" />
                <div>
                  <div class="font-extrabold text-sky-800 leading-tight">${this._escapeHtml(p.name)} (${this._escapeHtml(p.code)})</div>
                  <div class="text-[10px] text-slate-600">${this._escapeHtml(p.city)} • ${p.platforms || 2} Platforms</div>
                </div>
              </div>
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

  _renderActiveScopeLayers() {
    if (!this.map) return;

    const trackSrc = this.map.getSource('railway-tracks');
    const stSrc = this.map.getSource('punjab-stations');
    const crSrc = this.map.getSource('punjab-crossings');

    if (this.showFullPunjab && this.punjabNetwork && Array.isArray(this.punjabNetwork.tracks)) {
      this._mergeProgressiveTracks(this.punjabNetwork.tracks, 2, true);
    } else if (this.loadedTrackFeatures.size === 0 && Array.isArray(this.topology?.tracks)) {
      this._mergeProgressiveTracks(this.topology.tracks, 2, false);
    }

    if (trackSrc) {
      const features = Array.from(this.loadedTrackFeatures.values(), (item) => item.feature);
      trackSrc.setData({ type: 'FeatureCollection', features });
    }

    const activeStations = this.showFullPunjab && this.punjabNetwork
      ? this.punjabNetwork.stations || []
      : [];
    if (stSrc) {
      stSrc.setData({
        type: 'FeatureCollection',
        features: activeStations.map((s) => ({
          type: 'Feature',
          properties: {
            code: s.code,
            name: s.name,
            city: s.city,
            platforms: s.platforms,
            railway_line: s.railway_line,
          },
          geometry: { type: 'Point', coordinates: [s.longitude, s.latitude] },
        })),
      });
    }

    const activeCrossings = this.showFullPunjab && this.punjabNetwork
      ? this.punjabNetwork.crossings || []
      : [];
    if (crSrc) {
      crSrc.setData({
        type: 'FeatureCollection',
        features: activeCrossings.map((c) => ({
          type: 'Feature',
          properties: {
            id: c.id,
            local_name: c.local_name,
            short_name: c.short_name || c.official_lc_no || 'Phatak',
            official_lc_no: c.official_lc_no || 'LC',
            city: c.city,
            status: c.status,
          },
          geometry: { type: 'Point', coordinates: [c.longitude, c.latitude] },
        })),
      });
    }

    if (this.map.getLayer('punjab-crossings-layer')) {
      this.map.setLayoutProperty('punjab-crossings-layer', 'visibility', this.showCrossings ? 'visible' : 'none');
    }

    this._updateScopeCountBadges();
  }

  _updateScopeCountBadges() {
    const trkCount = document.getElementById('mapTrackCount');
    const stCount = document.getElementById('mapStationCount');
    const crCount = document.getElementById('mapCrossingCount');
    const loadedTrackLen = this.loadedTrackFeatures.size || (this.topology?.tracks || []).length;
    const totalTrackLen = this.topology?.total_tracks || this.totalDatasetTracks || loadedTrackLen;

    if (this.showFullPunjab && this.punjabNetwork) {
      if (trkCount) trkCount.textContent = `${loadedTrackLen} Punjab Tracks`;
      if (stCount) stCount.textContent = `${(this.punjabNetwork.stations || []).length} Stations`;
      if (crCount) crCount.textContent = `${(this.punjabNetwork.crossings || []).length} Phataks`;
      return;
    }
    const cityLabel = this.topology?.city || this.selectedCity;
    const primaryStations = (this.topology?.stations || []).filter((s) => s.is_primary_city);
    const stLen = primaryStations.length > 0 ? primaryStations.length : Math.min(1, (this.topology?.stations || []).length);
    const crLen = (this.topology?.crossings || []).length;
    if (trkCount) {
      trkCount.textContent =
        loadedTrackLen >= totalTrackLen
          ? `${totalTrackLen} Punjab Tracks`
          : `${loadedTrackLen} / ${totalTrackLen} Tracks`;
    }
    if (stCount) stCount.textContent = `${stLen} Station${stLen === 1 ? '' : 's'}`;
    if (crCount) crCount.textContent = `${crLen} ${cityLabel} Phataks`;
  }

  _resetProgressiveTracks() {
    this.loadedTrackIds.clear();
    this.loadedTrackFeatures.clear();
    this.loadedTrackCoverage = [];
    this.fullStateTracksLodRank = -1;
    if (this._trackFetchDebounceTimer) {
      clearTimeout(this._trackFetchDebounceTimer);
      this._trackFetchDebounceTimer = null;
    }
  }

  _getLodRankForZoom(zoom) {
    if (zoom >= 9.0) return 2; // full precision
    if (zoom >= 7.5) return 1; // medium RDP LOD
    return 0; // low RDP LOD for state-wide overview
  }

  _isBoundsCovered(minLat, minLng, maxLat, maxLng, neededLodRank) {
    if (this.fullStateTracksLodRank >= neededLodRank) return true;
    for (const box of this.loadedTrackCoverage) {
      if (
        box.lodRank >= neededLodRank &&
        box.minLat <= minLat + 1e-4 &&
        box.minLng <= minLng + 1e-4 &&
        box.maxLat >= maxLat - 1e-4 &&
        box.maxLng >= maxLng - 1e-4
      ) {
        return true;
      }
    }
    return false;
  }

  _mergeProgressiveTracks(trackList, lodRank, flushToMap = true) {
    if (!Array.isArray(trackList) || trackList.length === 0) return 0;
    let changed = 0;

    for (const t of trackList) {
      const id = String(t.id ?? '');
      if (!id) continue;
      const existing = this.loadedTrackFeatures.get(id);
      if (existing && existing.lodRank >= lodRank) {
        continue;
      }

      const feature = {
        type: 'Feature',
        properties: { id, name: t.name || 'Punjab Broad Gauge Rail' },
        geometry: {
          type: 'LineString',
          coordinates: (t.coords || []).map(([lat, lon]) => [lon, lat]),
        },
      };
      this.loadedTrackIds.add(id);
      this.loadedTrackFeatures.set(id, { feature, lodRank });
      changed += 1;
    }

    if (flushToMap && changed > 0 && this.map) {
      const trackSrc = this.map.getSource('railway-tracks');
      if (trackSrc) {
        trackSrc.setData({
          type: 'FeatureCollection',
          features: Array.from(this.loadedTrackFeatures.values(), (x) => x.feature),
        });
      }
      this._updateScopeCountBadges();
    }
    return changed;
  }

  _scheduleProgressiveTrackLoad(delayMs = 200, throttle = false) {
    if (!this.map || this.activeEngine === 'google') return;
    if (throttle) {
      // Do NOT reset timer repeatedly during continuous wheel zoom/pan so tracks stream in smoothly
      if (this._trackFetchDebounceTimer) return;
      this._trackFetchDebounceTimer = setTimeout(() => {
        this._trackFetchDebounceTimer = null;
        this._fetchProgressiveTracksForViewport();
      }, delayMs);
      return;
    }
    if (this._trackFetchDebounceTimer) {
      clearTimeout(this._trackFetchDebounceTimer);
    }
    this._trackFetchDebounceTimer = setTimeout(() => {
      this._trackFetchDebounceTimer = null;
      this._fetchProgressiveTracksForViewport();
    }, delayMs);
  }

  async _fetchProgressiveTracksForViewport() {
    if (!this.map || this.activeEngine === 'google') return;

    const bounds = this.map.getBounds();
    if (!bounds) return;

    const zoom = Number(this.map.getZoom() || 12);
    const lodRank = this._getLodRankForZoom(zoom);
    const sw = bounds.getSouthWest();
    const ne = bounds.getNorthEast();

    // Expand visible viewport in +10 km snapped increments (~0.09 deg lat, ~0.105 deg lon at 31N)
    const stepLat = 10.0 / 111.0;
    const stepLon = 10.0 / 95.0;
    let minLat = Math.floor(sw.lat / stepLat) * stepLat - stepLat;
    let maxLat = Math.ceil(ne.lat / stepLat) * stepLat + stepLat;
    let minLng = Math.floor(sw.lng / stepLon) * stepLon - stepLon;
    let maxLng = Math.ceil(ne.lng / stepLon) * stepLon + stepLon;

    // Expand cleanly to full Punjab state coverage once zoomed out to regional/state level
    const isStateWide =
      zoom <= 8.9 ||
      (maxLat - minLat >= 1.35 && maxLng - minLng >= 1.45);
    if (isStateWide) {
      minLat = 29.2;
      maxLat = 32.8;
      minLng = 73.6;
      maxLng = 77.2;
    } else {
      minLat = Math.max(29.0, Math.min(33.0, minLat));
      maxLat = Math.max(29.0, Math.min(33.0, maxLat));
      minLng = Math.max(73.5, Math.min(77.5, minLng));
      maxLng = Math.max(73.5, Math.min(77.5, maxLng));
    }

    if (this._isBoundsCovered(minLat, minLng, maxLat, maxLng, lodRank)) {
      return;
    }

    // Fast path (< 3 ms): if background off-map cache is warmed in RAM, merge matching tracks immediately
    if (this._warmTrackCache) {
      const matched = this._warmTrackCache.filter(
        (t) =>
          t.maxLat >= minLat &&
          t.minLat <= maxLat &&
          t.maxLng >= minLng &&
          t.minLng <= maxLng
      );
      if (matched.length > 0) {
        this._mergeProgressiveTracks(matched, lodRank, true);
        if (isStateWide) {
          this.fullStateTracksLodRank = Math.max(this.fullStateTracksLodRank, lodRank);
        } else {
          this.loadedTrackCoverage.push({ minLat, minLng, maxLat, maxLng, lodRank });
        }
        this._updateScopeCountBadges();
        return;
      }
    }

    if (this._isFetchingProgressiveTracks) {
      this._pendingTrackFetch = true;
      return;
    }

    this._isFetchingProgressiveTracks = true;
    try {
      const url =
        `/apis/tracks?min_lat=${minLat.toFixed(5)}&min_lng=${minLng.toFixed(5)}` +
        `&max_lat=${maxLat.toFixed(5)}&max_lng=${maxLng.toFixed(5)}&zoom=${zoom.toFixed(2)}`;
      const res = await this._fetchJson(url);
      if (res && typeof res.total_tracks === 'number') {
        this.totalDatasetTracks = res.total_tracks;
      }

      const respLodRank = res?.lod === 'full' ? 2 : res?.lod === 'medium' ? 1 : 0;
      if (Array.isArray(res?.tracks)) {
        this._mergeProgressiveTracks(res.tracks, respLodRank, true);
      }

      if (isStateWide) {
        this.fullStateTracksLodRank = Math.max(this.fullStateTracksLodRank, respLodRank);
      } else {
        this.loadedTrackCoverage.push({
          minLat,
          minLng,
          maxLat,
          maxLng,
          lodRank: respLodRank,
        });
        if (this.loadedTrackCoverage.length > 40) {
          this.loadedTrackCoverage = this.loadedTrackCoverage.slice(-25);
        }
      }
      this._updateScopeCountBadges();
    } catch (err) {
      console.warn('Progressive track load failed:', err);
    } finally {
      this._isFetchingProgressiveTracks = false;
      if (this._pendingTrackFetch) {
        this._pendingTrackFetch = false;
        this._scheduleProgressiveTrackLoad(80, false);
      }
    }
  }

  _warmRegionalTrackCache() {
    if (this._warmTrackCache || this._warmCachePromise) return;
    setTimeout(async () => {
      if (this._warmTrackCache || this._warmCachePromise) return;
      this._warmCachePromise = this._fetchJson('/apis/tracks?min_lat=29.2&min_lng=73.6&max_lat=32.8&max_lng=77.2&zoom=12.0')
        .then((res) => {
          if (Array.isArray(res?.tracks)) {
            this._warmTrackCache = res.tracks.map((t) => {
              let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
              for (const [lat, lon] of t.coords || []) {
                if (lat < minLat) minLat = lat;
                if (lat > maxLat) maxLat = lat;
                if (lon < minLng) minLng = lon;
                if (lon > maxLng) maxLng = lon;
              }
              return { ...t, minLat, maxLat, minLng, maxLng };
            });
          }
        })
        .catch(() => {})
        .finally(() => {
          this._warmCachePromise = null;
        });
    }, 350);
  }

  async loadCityTopology(city) {
    this.selectedCity = city;
    this.showFullPunjab = false;
    this._resetProgressiveTracks();
    this.stateManager.reset();
    this._clearTrainMarkers();

    try {
      const topo = await this._fetchJson(`/apis/admin/map/topology?city=${encodeURIComponent(city)}`);
      this.topology = topo;
      if (typeof topo.total_tracks === 'number') {
        this.totalDatasetTracks = topo.total_tracks;
      }
      if (Array.isArray(topo.tracks)) {
        this._mergeProgressiveTracks(topo.tracks, 2, false);
      }
      if (topo.center) {
        this.loadedTrackCoverage.push({
          minLat: topo.center.latitude - 0.14,
          minLng: topo.center.longitude - 0.16,
          maxLat: topo.center.latitude + 0.14,
          maxLng: topo.center.longitude + 0.16,
          lodRank: 2,
        });
      }

      if (!topo.track_geometry_available) {
        this._showBanner('warn', 'Train route data unavailable for this city corridor.');
      } else {
        this._clearWarningBannerIfNoErrors();
      }

      if (this.activeEngine === 'google' && this.googleEngine) {
        this.googleEngine.flyTo(topo.center.latitude, topo.center.longitude, 13.0);
        this.googleEngine.renderLandmarks(topo.landmarks || []);
      } else if (this.map) {
        this._renderActiveScopeLayers();
        this._renderCityExtras(topo);
        this.fitPhataksInView();
      }

      this._populateQuickSelectors(topo);
      this._warmRegionalTrackCache();
    } catch (err) {
      console.error('Failed loading topology:', err);
      this._showBanner('error', `Failed to load railway topology for ${city}.`);
    }
  }

  fitPhataksInView() {
    if (!this.topology) return;
    this.showFullPunjab = false;
    this._setFollowTrainActive(false);
    if (this.map) this._renderActiveScopeLayers();

    const center = this.topology.center;
    if (this.activeEngine === 'google' && this.googleEngine) {
      this.googleEngine.flyTo(center.latitude, center.longitude, 13.4);
      return;
    }
    if (!this.map || !this.glLib) return;

    const allCrossings = this.topology.crossings || [];
    const primaryStations = (this.topology.stations || []).filter((s) => s.is_primary_city);
    const fitPoints = [...allCrossings, ...primaryStations];

    if (fitPoints.length <= 1) {
      const targetPt = fitPoints[0] || center;
      this.map.flyTo({
        center: [targetPt.longitude, targetPt.latitude],
        zoom: 14.2,
        pitch: this.is3D ? 48 : 0,
        bearing: this.is3D ? -14 : 0,
        duration: 420,
        essential: true,
      });
      return;
    }

    const bounds = new this.glLib.LngLatBounds(
      [fitPoints[0].longitude, fitPoints[0].latitude],
      [fitPoints[0].longitude, fitPoints[0].latitude]
    );
    for (const p of fitPoints) {
      bounds.extend([p.longitude, p.latitude]);
    }
    this.map.fitBounds(bounds, {
      padding: { top: 92, bottom: 96, left: 74, right: 86 },
      minZoom: 9.2,
      maxZoom: allCrossings.length <= 3 ? 14.2 : 14.5,
      pitch: this.is3D ? 48 : 0,
      bearing: this.is3D ? -14 : 0,
      duration: 420,
      essential: true,
    });
  }

  _clearCityDomMarkers() {
    for (const m of this.stationMarkers) m.remove();
    this.stationMarkers = [];
    for (const entry of this.crossingMarkerMap.values()) entry.marker.remove();
    this.crossingMarkerMap.clear();
  }

  _renderCityExtras(topo) {
    this._renderCityStationAndCrossingMarkers(topo);
    this._renderLandmarkMarkers(topo.landmarks || []);
  }

  _renderCityStationAndCrossingMarkers(topo) {
    this._clearCityDomMarkers();
    if (!this.map || !this.glLib || !topo) return;

    // Show ONLY the selected city's primary station(s) by default so foreign cities stay hidden
    const allStations = topo.stations || [];
    const primaryStations = allStations.filter((s) => s.is_primary_city);
    const stationsToShow = primaryStations.length > 0 ? primaryStations : allStations.slice(0, 1);

    const activeStationCodes = [];
    for (const s of stationsToShow) {
      activeStationCodes.push(s.code);
      const el = document.createElement('div');
      el.className = 'cursor-pointer select-none flex flex-col items-center';
      el.innerHTML = `
        <img
          src="/static/images/old_station.png"
          alt="${this._escapeHtml(s.name)}"
          class="w-9 h-9 object-contain"
          style="filter: drop-shadow(0 3px 6px rgba(15, 23, 42, 0.55));"
        />
        <span class="mt-0.5 px-2 py-0.5 rounded-md bg-white/95 text-sky-800 font-bold text-[9.5px] shadow-md whitespace-nowrap border border-sky-200">
          ${this._escapeHtml(s.code)} • ${this._escapeHtml(s.name.replace(/ Railway Station$/i, ''))}
        </span>
      `;
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const crowd = this.latestCrowd.find((c) => c.station_code === s.code);
        const crowdText = crowd
          ? `Crowd: ${crowd.label}${crowd.score_percent != null ? ` (${crowd.score_percent}%)` : ''}`
          : 'Station sensor active';
        const detailPayload = {
          title: `${s.name} (${s.code})`,
          image: '/static/images/old_station.png',
          badgeText: 'RAILWAY STATION',
          badgeBg: '#0284c7',
          badgeFg: '#ffffff',
          subtitle: `${s.city} • ${s.platforms || 2} Platforms`,
          metaLine: s.railway_line || 'Northern Railway Corridor',
          rows: [
            { label: 'Station Code', value: s.code },
            { label: 'Status', value: crowdText },
            { label: 'Coordinates', value: `${Number(s.latitude).toFixed(5)}, ${Number(s.longitude).toFixed(5)}` },
          ],
          ctaText: 'FIT STATION IN MAP',
          lngLat: [s.longitude, s.latitude],
        };
        this._openTargetPreviewPopup(detailPayload);
      });
      const marker = new this.glLib.Marker({ element: el, anchor: 'center' })
        .setLngLat([s.longitude, s.latitude])
        .addTo(this.map);
      this.stationMarkers.push(marker);
    }

    // Show ALL Phataks belonging to this city (never clipped — every city crossing fits in view!)
    const activeCrossingIds = [];
    if (this.showCrossings) {
      const crossings = topo.crossings || [];
      for (const c of crossings) {
        activeCrossingIds.push(c.id);
        const live = this.latestCrossingsLive.get(c.id) || null;
        const el = document.createElement('div');
        el.className = 'cursor-pointer select-none flex flex-col items-center';
        el.innerHTML = this._buildCrossingPinHtml(c, live);
        el.style.display = this.statusFilters.has(live?.status_key || 'OPEN') ? 'flex' : 'none';
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          const currentLive = this.latestCrossingsLive.get(c.id) || live;
          this._openCrossingPopup(c, currentLive);
        });
        const marker = new this.glLib.Marker({ element: el, anchor: 'center' })
          .setLngLat([c.longitude, c.latitude])
          .addTo(this.map);
        this.crossingMarkerMap.set(c.id, { marker, el, crossing: c });
      }
    }

    try {
      if (this.map.getLayer('punjab-stations-layer')) {
        this.map.setFilter('punjab-stations-layer', ['!', ['in', ['get', 'code'], ['literal', activeStationCodes]]]);
      }
      if (this.map.getLayer('punjab-crossings-layer')) {
        this.map.setFilter('punjab-crossings-layer', ['!', ['in', ['get', 'id'], ['literal', activeCrossingIds]]]);
      }
    } catch (_) {}
  }

  _buildCrossingPinHtml(c, live) {
    const label = c.short_name || c.official_lc_no || 'Phatak';
    const sk = live?.status_key || 'OPEN';
    const isMovingAlert = sk === 'CLOSED' || sk === 'CLOSING_SOON';

    let statusBg = 'bg-emerald-600/95 border-emerald-200/80 text-white';
    let statusIcon = '🟢';
    let statusText = live?.status_label || 'Open';
    if (sk === 'CLOSED') {
      statusBg = 'bg-red-600/95 border-white text-white';
      statusIcon = '🔴';
      statusText = 'CLOSED';
    } else if (sk === 'CLOSING_SOON') {
      statusBg = 'bg-amber-500/95 border-amber-100 text-slate-950';
      statusIcon = '🟡';
      statusText = 'CLOSE SOON';
    } else if (sk === 'UNAVAILABLE') {
      statusBg = 'bg-slate-500/95 border-slate-300 text-white';
      statusIcon = '⚫';
      statusText = 'UNAVAILABLE';
    }

    const dotCount = Math.max(0, Math.min(6, live?.dot_count ?? 2));
    const darkGreyDots =
      dotCount > 0
        ? Array.from({ length: dotCount }, () => '<span class="w-1.5 h-1.5 rounded-full bg-slate-600 border border-slate-300/80 inline-block"></span>').join('')
        : '<span class="w-1.5 h-1.5 rounded-full bg-slate-500 inline-block"></span>';
    const peopleText = live?.people_count != null ? `👥 ${live.people_count}` : 'N/A';
    const trafficShort =
      live?.traffic_level === 'high'
        ? 'Heavy'
        : live?.traffic_level === 'medium'
          ? 'Med'
          : live?.traffic_level === 'unavailable'
            ? 'N/A'
            : 'Low';

    return `
      <div class="flex flex-col items-center">
        <!-- 1. Phatak Status First (Moving Alert when Closed / Closing Soon) -->
        <div class="${isMovingAlert ? 'traffic-pin-bob' : ''} flex flex-col items-center mb-0.5">
          <div class="px-1.5 py-0.5 rounded-full border shadow-lg text-[9px] font-extrabold whitespace-nowrap flex items-center space-x-1 ${statusBg}">
            <span>${statusIcon}</span>
            <span>${this._escapeHtml(statusText)}</span>
          </div>
          ${sk === 'CLOSED' ? '<div class="w-0 h-0 border-l-[4px] border-l-transparent border-r-[4px] border-r-transparent border-t-[6px] border-t-red-600 -mt-0.5"></div>' : ''}
        </div>

        <!-- 2. Transparent Phatak Gate PNG Icon -->
        <img
          src="/static/images/phatak_gate.png"
          alt="${this._escapeHtml(label)}"
          class="w-8 h-8 object-contain"
          style="filter: drop-shadow(0 3px 6px rgba(15, 23, 42, 0.6));"
        />

        <!-- 3. Single-line Phatak Name + Dark Grey Dots Traffic & People Count -->
        <span class="mt-0.5 px-2 py-0.5 rounded-md bg-white/95 text-slate-900 font-extrabold text-[9.5px] shadow-md whitespace-nowrap border border-slate-200">
          ${this._escapeHtml(label)}
        </span>
        <div class="mt-0.5 px-2 py-0.5 rounded-full bg-white/95 border border-slate-200 text-slate-700 text-[8.5px] font-bold flex items-center space-x-1 shadow-sm whitespace-nowrap">
          <span class="inline-flex items-center space-x-0.5">${darkGreyDots}</span>
          <span>${peopleText} • ${trafficShort}</span>
        </div>
      </div>
    `;
  }

  _openCrossingPopup(c, live) {
    const label = c.short_name || c.official_lc_no || 'Phatak';
    const sk = live?.status_key || 'OPEN';
    const statusText = (live?.status_label || 'Open').toUpperCase();
    const statusColor = live?.color_hex || '#10B981';
    const trafficText = live?.traffic_label || 'Low Traffic';
    const peopleText = live?.people_count != null ? `${live.people_count} people nearby` : 'Unavailable';
    const etaValue = live?.nearest_train
      ? `${live.nearest_train}${live.eta_minutes != null ? ` (~${live.eta_minutes} min)` : ''}`
      : 'No approaching train';

    this._openTargetPreviewPopup({
      title: c.local_name || label,
      image: '/static/images/phatak_gate.png',
      badgeText: statusText,
      badgeBg: sk === 'CLOSING_SOON' ? '#f59e0b' : statusColor,
      badgeFg: sk === 'CLOSING_SOON' ? '#0f172a' : '#ffffff',
      subtitle: `${c.official_lc_no || 'Level Crossing'} • ${c.city || ''}`,
      metaLine: `Road Traffic: ${trafficText} • ${peopleText}`,
      rows: [
        { label: 'Gate Status', value: live?.status_label || 'Open' },
        { label: 'Traffic & Crowd', value: `${trafficText} (${peopleText})` },
        { label: 'Nearest Train', value: etaValue },
        { label: 'Gate Type', value: c.status || 'Manned Crossing' },
        { label: 'Coordinates', value: `${Number(c.latitude).toFixed(5)}, ${Number(c.longitude).toFixed(5)}` },
      ],
      ctaText: 'FOCUS PHATAK ON MAP',
      lngLat: [c.longitude, c.latitude],
    });
  }

  _updateCrossingLiveMarkers(crossingsLive) {
    if (!Array.isArray(crossingsLive)) return;
    for (const item of crossingsLive) {
      this.latestCrossingsLive.set(item.crossing_id, item);
      const entry = this.crossingMarkerMap.get(item.crossing_id);
      if (entry) {
        entry.el.innerHTML = this._buildCrossingPinHtml(entry.crossing, item);
        const sk = item.status_key || 'OPEN';
        entry.el.style.display = this.statusFilters.has(sk) ? 'flex' : 'none';
      }
    }
    this._renderCrossingTrafficDots(crossingsLive);
  }

  _renderCrossingTrafficDots(crossingsLive) {
    if (!this.map) return;

    const visibleItems = (crossingsLive || []).filter((item) =>
      this.statusFilters.has(item.status_key || 'OPEN')
    );

    // 1. Colored Open / Close Soon / Closed / Unavailable circle halos around each Phatak (NOT on Railway Stations!)
    const haloSrc = this.map.getSource('phatak-status-halos');
    if (haloSrc) {
      const haloFeatures = visibleItems.map((item) => ({
        type: 'Feature',
        properties: {
          crossing_id: item.crossing_id,
          status_key: item.status_key,
          color_hex: item.color_hex || '#10B981',
        },
        geometry: {
          type: 'Point',
          coordinates: [item.longitude, item.latitude],
        },
      }));
      haloSrc.setData({ type: 'FeatureCollection', features: haloFeatures });
    }

    // 2. Dark Grey Dots around each Phatak representing road traffic & people waiting
    const src = this.map.getSource('crossing-traffic-dots');
    if (!src) return;
    const features = [];
    for (const item of visibleItems) {
      const count = Math.max(0, Math.min(8, item.dot_count || 0));
      for (let i = 0; i < count; i++) {
        const angle = (i / Math.max(1, count)) * Math.PI * 2 + (i % 2) * 0.35;
        const radiusDegLat = 0.00045 + (i % 3) * 0.00022;
        const radiusDegLon = 0.00055 + (i % 3) * 0.00025;
        features.push({
          type: 'Feature',
          properties: { crossing_id: item.crossing_id, traffic_level: item.traffic_level },
          geometry: {
            type: 'Point',
            coordinates: [
              item.longitude + Math.cos(angle) * radiusDegLon,
              item.latitude + Math.sin(angle) * radiusDegLat,
            ],
          },
        });
      }
    }
    src.setData({ type: 'FeatureCollection', features });
  }

  _renderLandmarkMarkers(landmarks) {
    for (const m of this.landmarkMarkers) m.remove();
    this.landmarkMarkers = [];
    if (!this.map || !this.showLandmarks || !this.glLib) return;

    for (const lm of landmarks) {
      const el = document.createElement('div');
      el.className = 'cursor-pointer select-none';
      el.innerHTML = `
        <div class="w-6 h-6 rounded-full bg-white/95 border border-indigo-500 flex items-center justify-center text-xs shadow-md" title="${this._escapeHtml(lm.name)}">
          ${lm.icon || '📍'}
        </div>
      `;
      const popup = new this.glLib.Popup({ offset: 12, closeButton: true }).setHTML(`
        <div class="text-xs text-slate-900 font-sans p-0.5">
          <div class="font-bold">${this._escapeHtml(lm.name)}</div>
          <div class="text-[10px] text-slate-600">${this._escapeHtml(lm.category)} • ${this._escapeHtml(lm.source)}</div>
        </div>
      `);
      const marker = new this.glLib.Marker({ element: el, anchor: 'center' })
        .setLngLat([lm.longitude, lm.latitude])
        .setPopup(popup)
        .addTo(this.map);
      this.landmarkMarkers.push(marker);
    }
  }

  _clearTrafficAnnotationMarkers() {
    for (const m of this.trafficAnnotationMarkers) m.remove();
    this.trafficAnnotationMarkers = [];
  }

  _renderTrafficAnnotationPins(crowdItems) {
    this._clearTrafficAnnotationMarkers();
    if (!this.map || !this.glLib) return;

    const redItems = (crowdItems || []).filter((c) => c.level === 'high' || c.color === 'red');
    for (const c of redItems) {
      const el = document.createElement('div');
      el.className = 'cursor-pointer select-none relative flex flex-col items-center';
      el.innerHTML = `
        <div class="traffic-pin-bob flex flex-col items-center">
          <div class="px-2 py-1 rounded-full bg-red-600 text-white border-2 border-white shadow-xl flex items-center space-x-1 text-[10px] font-extrabold whitespace-nowrap">
            <span>🚦</span>
            <span>TRAFFIC ${c.score_percent != null ? `${c.score_percent}%` : 'HIGH'}</span>
          </div>
          <div class="w-0 h-0 border-l-[6px] border-l-transparent border-r-[6px] border-r-transparent border-t-[9px] border-t-red-600 -mt-0.5 drop-shadow"></div>
        </div>
        <div class="relative w-3 h-3 mt-0.5">
          <span class="traffic-pulse-ring absolute left-1/2 top-1/2 w-7 h-7 rounded-full border-2 border-red-500 bg-red-500/25 pointer-events-none"></span>
          <span class="block w-3 h-3 rounded-full bg-red-600 border-2 border-white shadow"></span>
        </div>
      `;
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        this._openPopup(
          [c.longitude, c.latitude],
          `
            <div class="text-xs text-slate-900 space-y-1 max-w-[235px]">
              <div class="font-extrabold text-red-700 flex items-center space-x-1">
                <span>🚦</span><span>Heavy Traffic Alert • ${this._escapeHtml(c.station_name)}</span>
              </div>
              <div class="text-[11px] font-semibold text-red-600">${this._escapeHtml(c.label)} (${c.score_percent ?? '--'}%)</div>
              <div class="text-[11px]"><span class="font-semibold">Road:</span> ${this._escapeHtml(c.nearby_road_congestion || 'Congested approach')}</div>
              <div class="text-[11px]"><span class="font-semibold">Platform:</span> ${this._escapeHtml(c.platform_density || 'High crowd')}</div>
            </div>
          `
        );
      });
      const marker = new this.glLib.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([c.longitude, c.latitude])
        .addTo(this.map);
      this.trafficAnnotationMarkers.push(marker);
    }
  }

  _renderCrowdLayer(crowdItems) {
    // Keep Railway Stations free of red/colored traffic circles (moved to Phataks!)
    this._clearTrafficAnnotationMarkers();
    if (this.activeEngine === 'google' && this.googleEngine) {
      this.googleEngine.renderCrowdCircles([]);
      return;
    }
    if (!this.map) return;
    const src = this.map.getSource('station-crowd-halos');
    if (src) {
      src.setData({ type: 'FeatureCollection', features: [] });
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

    this._setConnectionPill('connecting', 'Connecting Live...');

    // Immediate snapshot + 3s handshake guard so UI switches cleanly to Live Polling if WS proxy stalls
    this._fetchJson(`/apis/admin/map/live?city=${encodeURIComponent(this.selectedCity)}`)
      .then((snap) => this._handleTelemetryPayload(snap))
      .catch(() => {});

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      if (this._wsConnectTimeout) clearTimeout(this._wsConnectTimeout);
      this._wsConnectTimeout = setTimeout(() => {
        if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
          this._setConnectionPill('polling', 'Live Polling');
          this._startPollingFallback();
        }
      }, 3000);

      ws.onopen = () => {
        if (this._wsConnectTimeout) {
          clearTimeout(this._wsConnectTimeout);
          this._wsConnectTimeout = null;
        }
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
    const crossingsLive = payload.crossings_live || [];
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
    this._updateCrossingLiveMarkers(crossingsLive);
    this._updateSelectedTrainRouteHighlight();
    this._populateTrainJumpSelect();

    const syncLabel = document.getElementById('mapLastUpdate');
    if (syncLabel) syncLabel.textContent = new Date().toLocaleTimeString('en-IN');
  }

  _syncTrainMarkers(trains) {
    if (this.activeEngine === 'google' && this.googleEngine) {
      this.googleEngine.syncTrains(
        trains,
        (tr, isSelected) =>
          this._buildTrainPhotoMarkerHtml(
            tr,
            isSelected !== undefined ? isSelected : tr.trainNumber === this.selectedTrainNumber
          ),
        this.pollIntervalSec
      );
      return;
    }
    if (!this.map) return;

    const nowMs = performance.now();
    const glideDurationMs = Math.max(1600, this.pollIntervalSec * 1000 * 1.05);
    const activeIds = new Set();

    for (const tr of trains) {
      activeIds.add(tr.trainNumber);
      const pos = tr.trackLocation || tr.filteredLocation;
      if (!pos) continue;

      const isSelected = tr.trainNumber === this.selectedTrainNumber;
      const snappedTarget = this._snapLngLatToTrainRoute(
        pos.longitude,
        pos.latitude,
        tr.routeCoordinates
      );

      let entry = this.trainMarkers.get(tr.trainNumber);
      if (!entry) {
        const el = document.createElement('div');
        el.className = 'cursor-pointer select-none';
        el.innerHTML = this._buildTrainPhotoMarkerHtml(tr, isSelected);
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          this.selectTrain(tr.trainNumber, false);
          this._openTrainPopup(entry?.train || tr, entry?.currentLngLat || snappedTarget);
        });

        const marker = new (this.glLib || maplibregl).Marker({ element: el, anchor: 'center' })
          .setLngLat(snappedTarget)
          .addTo(this.map);

        entry = {
          marker,
          el,
          train: tr,
          startLngLat: [...snappedTarget],
          currentLngLat: [...snappedTarget],
          targetLngLat: [...snappedTarget],
          startTimeMs: nowMs,
          durationMs: glideDurationMs,
        };
        this.trainMarkers.set(tr.trainNumber, entry);
      } else {
        // Set start = where marker smoothly is RIGHT NOW, and glide evenly without flickering DOM
        entry.startLngLat = [...entry.currentLngLat];
        entry.targetLngLat = [...snappedTarget];
        entry.startTimeMs = nowMs;
        entry.durationMs = glideDurationMs;
        entry.train = tr;
        this._updateTrainMarkerElement(entry.el, tr, isSelected);
      }
    }

    for (const [id, entry] of this.trainMarkers.entries()) {
      if (!activeIds.has(id)) {
        entry.marker.remove();
        this.trainMarkers.delete(id);
      }
    }
  }

  _snapLngLatToTrainRoute(lng, lat, routeCoords) {
    if (!Array.isArray(routeCoords) || routeCoords.length < 2) {
      return [lng, lat];
    }
    let best = null;
    for (let i = 0; i < routeCoords.length - 1; i++) {
      const a = routeCoords[i];
      const b = routeCoords[i + 1];
      const proj = projectPointOntoSegment(lat, lng, a[0], a[1], b[0], b[1]);
      if (!best || proj.distanceMeters < best.distanceMeters) {
        best = proj;
      }
    }
    return best ? [best.longitude, best.latitude] : [lng, lat];
  }

  _getTrainVisualTransforms(tr, isSelected) {
    const selectedOutline = isSelected
      ? 'drop-shadow(0 0 8px rgba(251, 191, 36, 0.95))'
      : 'drop-shadow(0 3px 6px rgba(15, 23, 42, 0.45))';
    const normBearing = (((tr.bearingDeg || 0) % 360) + 360) % 360;
    // old_train.svg faces LEFT (270° West) in 3/4 view. Flip horizontally for Eastward travel so train stays upright & nose faces direction!
    const trainImgTransform =
      normBearing > 180
        ? `rotate(${Math.round(normBearing - 270)}deg)`
        : `scaleX(-1) rotate(${Math.round(90 - normBearing)}deg)`;
    const arrowDir = Math.round(normBearing);
    return { selectedOutline, trainImgTransform, arrowDir };
  }

  _updateTrainMarkerElement(el, tr, isSelected) {
    if (!el) return;
    const { selectedOutline, trainImgTransform, arrowDir } = this._getTrainVisualTransforms(tr, isSelected);
    const imgEl = el.querySelector('[data-train-img]');
    const arrowEl = el.querySelector('[data-train-arrow]');
    const labelEl = el.querySelector('[data-train-label]');
    if (imgEl) {
      imgEl.style.transform = trainImgTransform;
      imgEl.style.filter = selectedOutline;
    }
    if (arrowEl) {
      arrowEl.style.transform = `rotate(${arrowDir}deg)`;
      arrowEl.title = `Heading ${arrowDir}° (${tr.directionLabel || ''})`;
    }
    if (labelEl) {
      labelEl.textContent = `${tr.trainNumber} • ${Math.round(tr.speedKmh)} km/h • ${tr.directionLabel || ''}`;
    }
  }

  _buildTrainPhotoMarkerHtml(tr, isSelected) {
    const { selectedOutline, trainImgTransform, arrowDir } = this._getTrainVisualTransforms(tr, isSelected);

    return `
      <div class="relative w-12 h-9 flex items-center justify-center">
        <img
          data-train-img
          src="/static/images/old_train.svg"
          alt="Train ${this._escapeHtml(tr.trainNumber)}"
          style="transform: ${trainImgTransform}; filter: ${selectedOutline}; transition: transform 0.45s cubic-bezier(0.22, 1, 0.36, 1);"
          class="w-12 h-9 object-contain pointer-events-none"
        />
        <span
          data-train-arrow
          class="w-3.5 h-3.5 rounded-full bg-red-600/95 text-white text-[8px] font-black flex items-center justify-center shadow border border-white/90 absolute -right-1 -top-1 pointer-events-none"
          style="transform: rotate(${arrowDir}deg); transition: transform 0.45s cubic-bezier(0.22, 1, 0.36, 1);"
          title="Heading ${arrowDir}° (${this._escapeHtml(tr.directionLabel || '')})"
        >▲</span>
        <span
          data-train-label
          class="absolute top-full left-1/2 -translate-x-1/2 mt-0.5 px-1.5 py-0.5 rounded bg-slate-900/90 text-white font-mono font-bold text-[8.5px] shadow whitespace-nowrap border border-slate-600/70 pointer-events-none"
        >${this._escapeHtml(tr.trainNumber)} • ${Math.round(tr.speedKmh)} km/h • ${this._escapeHtml(tr.directionLabel || '')}</span>
      </div>
    `;
  }

  _openTrainPopup(tr, lngLat) {
    const pos = tr.trackLocation || tr.filteredLocation;
    this._openTargetPreviewPopup({
      title: `#${tr.trainNumber} • ${tr.trainName}`,
      image: '/static/images/old_train.svg',
      badgeText: `${Math.round(tr.speedKmh)} KM/H LIVE`,
      badgeBg: '#dc2626',
      badgeFg: '#ffffff',
      subtitle: `${tr.routeStatus} • ${tr.directionLabel || ''}`,
      metaLine: `Next: ${tr.nextStation || 'In transit'}`,
      rows: [
        { label: 'Nearest Station', value: tr.currentStation || '--' },
        { label: 'Next Station', value: tr.nextStation || '--' },
        { label: 'Speed & Direction', value: `${tr.speedKmh} km/h (${tr.directionLabel || ''})` },
        { label: 'Kalman Accuracy', value: `Track snap ${tr.trackDistanceMeters ?? '--'}m` },
        ...(pos ? [{ label: 'Coordinates', value: `${pos.latitude.toFixed(5)}, ${pos.longitude.toFixed(5)}` }] : []),
      ],
      ctaText: 'FOLLOW TRAIN ON MAP',
      lngLat,
    });
  }

  _openTargetPreviewPopup(detail) {
    if (!this.map || !this.glLib) return;
    this._pendingDetailPayload = detail;
    const cardHtml = `
      <div class="w-[225px] bg-white text-slate-900 font-sans">
        <div class="px-3.5 pt-3.5 pb-2 pr-8">
          <div class="font-extrabold text-[13px] text-slate-900 leading-snug">${this._escapeHtml(detail.title)}</div>
        </div>
        <div class="relative mx-3.5 mb-3 rounded-lg bg-slate-100 border border-slate-200/80 flex items-center justify-center h-24 overflow-visible">
          <img src="${this._escapeHtml(detail.image)}" alt="${this._escapeHtml(detail.title)}" class="h-16 w-auto object-contain" />
          <span
            class="absolute -bottom-2.5 left-2 px-2.5 py-0.5 rounded text-[9px] font-extrabold tracking-wider uppercase shadow-sm"
            style="background:${detail.badgeBg};color:${detail.badgeFg};"
          >${this._escapeHtml(detail.badgeText)}</span>
        </div>
        <div class="px-3.5 pt-1 pb-3 space-y-1">
          <div class="text-[10.5px] font-medium text-slate-500">${this._escapeHtml(detail.metaLine || detail.subtitle || '')}</div>
          <button
            type="button"
            onclick="window.adminMapCtrl?.openCurrentDetailPanel()"
            class="text-[10.5px] font-bold text-emerald-700 hover:text-emerald-800 hover:underline pt-0.5 block"
          >
            Click for more info &rarr;
          </button>
        </div>
      </div>
    `;
    this._openPopup(detail.lngLat, cardHtml);
  }

  openCurrentDetailPanel() {
    if (this._pendingDetailPayload) {
      this.openDetailPanel(this._pendingDetailPayload);
    }
  }

  openDetailPanel(detail) {
    const panel = document.getElementById('mapDetailPanel');
    const titleEl = document.getElementById('mapDetailTitle');
    const bodyEl = document.getElementById('mapDetailBody');
    if (!panel || !titleEl || !bodyEl) return;

    titleEl.textContent = detail.title || 'Details';
    bodyEl.innerHTML = `
      <div class="relative rounded-lg bg-slate-100 border border-slate-200/80 flex items-center justify-center h-36 mb-4">
        <img src="${this._escapeHtml(detail.image)}" alt="${this._escapeHtml(detail.title)}" class="h-24 w-auto object-contain" />
        <span
          class="absolute -bottom-3 left-3 px-3 py-1 rounded text-[10px] font-extrabold tracking-wider uppercase shadow"
          style="background:${detail.badgeBg};color:${detail.badgeFg};"
        >${this._escapeHtml(detail.badgeText)}</span>
      </div>
      <div class="pt-1 font-bold text-slate-900 text-xs">${this._escapeHtml(detail.subtitle || '')}</div>
      <div class="space-y-2.5 pt-1 border-t border-slate-100">
        ${(detail.rows || [])
          .map(
            (row) => `
            <div class="flex items-start justify-between gap-2 text-xs">
              <span class="text-slate-500 font-medium shrink-0">${this._escapeHtml(row.label)}</span>
              <span class="text-slate-800 font-semibold text-right">${this._escapeHtml(row.value)}</span>
            </div>
          `
          )
          .join('')}
      </div>
      <button
        type="button"
        id="detailPanelFlyBtn"
        class="mt-3 px-4 py-2 rounded border border-emerald-500 text-emerald-700 hover:bg-emerald-50 text-[11px] font-extrabold uppercase tracking-wider transition-colors"
      >
        ${this._escapeHtml(detail.ctaText || 'CENTER ON MAP')}
      </button>
    `;
    panel.classList.remove('hidden');

    const flyBtn = document.getElementById('detailPanelFlyBtn');
    if (flyBtn && detail.lngLat) {
      flyBtn.addEventListener('click', () => {
        if (detail.ctaText === 'FOLLOW TRAIN ON MAP') {
          this.resetFollowTrainView();
        } else {
          this._flyObserverToTarget(detail.lngLat[1], detail.lngLat[0], -20, false);
        }
      });
    }
  }

  closeDetailPanel() {
    document.getElementById('mapDetailPanel')?.classList.add('hidden');
  }

  toggleTopDropdown(panelId) {
    const ids = ['mapJumpMenuPanel', 'mapFilterMenuPanel'];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) continue;
      if (id === panelId) {
        el.classList.toggle('hidden');
      } else {
        el.classList.add('hidden');
      }
    }
  }

  _openPopup(lngLat, html) {
    if (!this.map || !this.glLib) return;
    if (this.activePopup) {
      this.activePopup.remove();
    }
    this.activePopup = new this.glLib.Popup({ offset: 14, closeButton: true, maxWidth: '260px' })
      .setLngLat(lngLat)
      .setHTML(html)
      .addTo(this.map);
  }

  _startAnimationLoop() {
    const step = (nowMs) => {
      if (this.activeEngine === 'google' && this.googleEngine) {
        this.googleEngine.stepAnimation(nowMs);
      } else {
        for (const entry of this.trainMarkers.values()) {
          const rawT = Math.min(1.0, Math.max(0.0, (nowMs - entry.startTimeMs) / Math.max(1, entry.durationMs)));
          // Smooth sine easing avoids sudden acceleration/deceleration jerks between GPS polls
          const t = 0.5 - 0.5 * Math.cos(Math.PI * rawT);
          const rawLng = entry.startLngLat[0] + (entry.targetLngLat[0] - entry.startLngLat[0]) * t;
          const rawLat = entry.startLngLat[1] + (entry.targetLngLat[1] - entry.startLngLat[1]) * t;
          const [lng, lat] = this._snapLngLatToTrainRoute(rawLng, rawLat, entry.train?.routeCoordinates);
          if (Math.abs(lng - entry.currentLngLat[0]) > 1e-8 || Math.abs(lat - entry.currentLngLat[1]) > 1e-8) {
            entry.currentLngLat[0] = lng;
            entry.currentLngLat[1] = lat;
            entry.marker.setLngLat(entry.currentLngLat);
          }

          // Smoothly track selected moving train at 202.3m / 81° pitch along track heading
          if (
            this.followTrainCamera &&
            !this._isFlyingToObserver &&
            this.map &&
            this.activeEngine !== 'google' &&
            entry.train?.trainNumber === this.selectedTrainNumber
          ) {
            const targetHeading = Number.isFinite(entry.train?.bearingDeg)
              ? entry.train.bearingDeg
              : this.cameraFollowBearing;
            const dBearing = shortestAngleDeltaDeg(this.cameraFollowBearing, targetHeading);
            this.cameraFollowBearing = (this.cameraFollowBearing + dBearing * 0.08 + 360) % 360;
            this.map.jumpTo({
              center: entry.currentLngLat,
              bearing: this.cameraFollowBearing,
            });
          }
        }
      }
      this.animFrameId = requestAnimationFrame(step);
    };
    this.animFrameId = requestAnimationFrame(step);
  }

  _updateSelectedTrainRouteHighlight() {
    const sel = this.latestTrains.find((t) => t.trainNumber === this.selectedTrainNumber);
    const coords = sel && Array.isArray(sel.routeCoordinates) && sel.routeCoordinates.length >= 2 ? sel.routeCoordinates : [];
    if (this.activeEngine === 'google' && this.googleEngine) {
      this.googleEngine.renderSelectedRoute(coords);
      return;
    }
    if (!this.map) return;
    const routeSrc = this.map.getSource('selected-train-route');
    if (routeSrc) {
      if (coords.length >= 2) {
        routeSrc.setData({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: {
                type: 'LineString',
                coordinates: coords.map(([lat, lon]) => [lon, lat]),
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

  _zoomForObserverDistance(latDeg, slantMeters = OBSERVER_SLANT_M) {
    const h = this.map?.getCanvas?.()?.clientHeight || 720;
    const fovDeg = this.map?.transform?.fov || 36.8698976;
    const fovRad = (fovDeg * Math.PI) / 180;
    const cameraToCenterPx = (0.5 / Math.tan(fovRad / 2)) * h;
    const metersPerPx = slantMeters / Math.max(100, cameraToCenterPx);
    const cosLat = Math.max(0.15, Math.cos((latDeg * Math.PI) / 180));
    const zoom = Math.log2((40075016.686 * cosLat) / (512 * metersPerPx));
    return Math.max(14.0, Math.min(20.5, Number(zoom.toFixed(2))));
  }

  _set3DButtonState(active) {
    this.is3D = Boolean(active);
    const btn = document.getElementById('map3DToggleBtn');
    if (btn) {
      btn.textContent = this.is3D ? '3D' : '2D';
      btn.className = this.is3D
        ? 'px-2.5 h-8 rounded-lg bg-blue-600 hover:bg-blue-500 border border-blue-500 text-white text-[11px] font-extrabold shadow-sm'
        : 'px-2.5 h-8 rounded-lg bg-white hover:bg-slate-50 border border-slate-200/90 text-slate-800 text-[11px] font-extrabold shadow-sm';
    }
  }

  _setFollowTrainActive(active) {
    this.followTrainCamera = Boolean(active);
    const btn = document.getElementById('mapFollowTrainBtn');
    if (btn) {
      btn.innerHTML = this.followTrainCamera ? '🎯 Following (81°)' : '🎯 Reset / Follow Train';
      btn.className = this.followTrainCamera
        ? 'px-2.5 h-8 rounded-lg bg-emerald-600 hover:bg-emerald-500 border border-emerald-500 text-white text-[11px] font-extrabold shadow-sm flex items-center gap-1 transition-colors'
        : 'px-2.5 h-8 rounded-lg bg-white hover:bg-slate-50 border border-slate-200/90 text-slate-800 text-[11px] font-extrabold shadow-sm flex items-center gap-1 transition-colors';
    }
  }

  selectTrain(trainNumber, centerMap = true) {
    this.selectedTrainNumber = String(trainNumber);
    this._syncTrainMarkers(this.latestTrains);
    this._updateSelectedTrainRouteHighlight();
    if (centerMap) {
      this.centerOnSelectedTrain();
    }
  }

  toggle3DMode() {
    this._set3DButtonState(!this.is3D);
    if (!this.is3D) {
      this._setFollowTrainActive(false);
    }
    if (this.map && this.activeEngine !== 'google') {
      const center = this.map.getCenter();
      this.map.easeTo({
        pitch: this.is3D ? OBSERVER_PITCH_DEG : 0,
        bearing: this.is3D ? (this.cameraFollowBearing || -16) : 0,
        zoom: this.is3D ? Math.max(this.map.getZoom(), this._zoomForObserverDistance(center.lat, OBSERVER_SLANT_M)) : this.map.getZoom(),
        duration: 650,
      });
    }
  }

  resetFollowTrainView() {
    const tr =
      this.latestTrains.find((t) => t.trainNumber === this.selectedTrainNumber) ||
      this.latestTrains[0];
    if (tr) {
      this.selectedTrainNumber = tr.trainNumber;
      const entry = this.trainMarkers.get(tr.trainNumber);
      const pos = entry
        ? { longitude: entry.currentLngLat[0], latitude: entry.currentLngLat[1] }
        : tr.trackLocation || tr.filteredLocation;
      if (pos) {
        this._flyObserverToTarget(
          pos.latitude,
          pos.longitude,
          Number.isFinite(tr.bearingDeg) ? tr.bearingDeg : 0,
          true
        );
        return;
      }
    }
    // Fallback to primary city station observer view if train telemetry not received yet
    const st = (this.topology?.stations || [])[0];
    if (st) {
      this._flyObserverToTarget(st.latitude, st.longitude, -20, false);
    }
  }

  _flyObserverToTarget(lat, lng, headingDeg = 0, trackFollow = false) {
    this._set3DButtonState(true);
    this._setFollowTrainActive(trackFollow);
    this.cameraFollowBearing = headingDeg;

    if (this.activeEngine === 'google' && this.googleEngine) {
      this.googleEngine.flyTo(lat, lng, 17.5);
      return;
    }
    if (!this.map) return;

    const targetZoom = this._zoomForObserverDistance(lat, OBSERVER_SLANT_M);
    this._isFlyingToObserver = true;
    this.map.flyTo({
      center: [lng, lat],
      zoom: targetZoom,
      pitch: OBSERVER_PITCH_DEG,
      bearing: headingDeg,
      speed: 1.35,
      essential: true,
    });
    this.map.once('moveend', () => {
      this._isFlyingToObserver = false;
    });
  }

  centerOnSelectedTrain() {
    this.resetFollowTrainView();
  }

  centerOnCity() {
    this.fitPhataksInView();
  }

  async zoomFullPunjab() {
    this.showFullPunjab = true;
    this._setFollowTrainActive(false);
    await this._loadFullPunjabNetwork();
    if (this.punjabNetwork?.tracks) {
      this._mergeProgressiveTracks(this.punjabNetwork.tracks, 2, false);
      this.fullStateTracksLodRank = 2;
    }
    if (this.activeEngine === 'google' && this.googleEngine) {
      this.googleEngine.flyTo(31.1471, 75.3412, 7.4);
    } else if (this.map) {
      this._renderActiveScopeLayers();
      this.map.flyTo({
        center: [75.3412, 31.1471],
        zoom: 7.4,
        pitch: this.is3D ? 28 : 0,
        bearing: 0,
        speed: 1.3,
      });
    }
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

  async setMapStyle(styleName) {
    if (styleName === 'google') {
      this.mapStyle = 'google';
      if (!this.googleMapsConfigured) {
        this._fallbackFromGoogleFailure(
          'GOOGLE_MAPS_API_KEY not configured on server. Add GOOGLE_MAPS_API_KEY (with Maps JavaScript API enabled) in Phatak Env, or using Crisp Street + TomTom Traffic.',
          this.activeEngine === 'google' || !this.map
        );
        return;
      }
      if (this.activeEngine !== 'google' || !this.googleEngine) {
        await this._initGoogleEngine();
      }
      return;
    }

    if (styleName.startsWith('mapbox-')) {
      if (!this.mapboxConfigured) {
        this._fallbackFromMapboxFailure(
          'MAPBOX_ACCESS_TOKEN not configured on server. Add MAPBOX_ACCESS_TOKEN in Phatak Env, or using Target Light.',
          false
        );
        if (this.activeEngine === 'google' || !this.map) {
          this._initMapLibre();
        }
        return;
      }
      this.mapboxAlertMessage = null;
      this.mapStyle = styleName;
    } else if (styleName === 'night' || styleName === 'main' || styleName === 'voyager' || styleName === 'positron') {
      this.mapStyle = styleName;
      if ((styleName === 'voyager' || styleName === 'positron') && this.mapboxAlertMessage === null) {
        this._clearWarningBannerIfNoErrors();
      }
    } else {
      this.mapStyle = 'positron';
    }

    const wantMapboxGl =
      this.mapStyle.startsWith('mapbox-') &&
      this.mapboxConfigured &&
      Boolean(this.mapboxAccessToken) &&
      typeof mapboxgl !== 'undefined';

    if (this.activeEngine === 'google' || !this.map || wantMapboxGl !== this.isUsingMapboxGl) {
      this._initMapLibre();
      return;
    }

    this.map.setStyle(this._buildMapStyle(this.mapStyle));
    this.map.once('style.load', async () => {
      await this._applyPostStyleLoadLayers();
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
      if (!code) return;
      const st = (this.topology?.stations || []).find((s) => s.code === code);
      if (st) {
        this._flyObserverToTarget(st.latitude, st.longitude, -20, false);
      }
    });

    document.getElementById('mapTrainJumpSelect')?.addEventListener('change', (e) => {
      if (e.target.value) this.selectTrain(e.target.value, true);
    });

    document.getElementById('mapIntervalSelect')?.addEventListener('change', (e) => {
      this.pollIntervalSec = Math.max(2, parseInt(e.target.value, 10) || 2);
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ action: 'set_interval', interval: this.pollIntervalSec }));
      }
    });

    document.getElementById('mapStyleSelect')?.addEventListener('change', (e) => {
      this.setMapStyle(e.target.value);
    });

    document.getElementById('mapToggleTraffic')?.addEventListener('change', (e) => {
      this.showTraffic = e.target.checked;
      const vis = this.showTraffic ? 'visible' : 'none';
      if (this.activeEngine === 'google' && this.googleEngine) {
        this.googleEngine.setTrafficVisible(this.showTraffic);
      } else if (this.map) {
        if (this.map.getLayer('tomtom-traffic-layer')) {
          this.map.setLayoutProperty('tomtom-traffic-layer', 'visibility', vis);
        }
        if (this.map.getLayer('mapbox-traffic-layer')) {
          this.map.setLayoutProperty('mapbox-traffic-layer', 'visibility', vis);
        }
      }
    });

    document.getElementById('mapToggleCrossings')?.addEventListener('change', (e) => {
      this.showCrossings = e.target.checked;
      if (this.activeEngine === 'google' && this.googleEngine) {
        this.googleEngine.setCrossingsVisible(this.showCrossings);
      } else {
        if (this.map && this.map.getLayer('punjab-crossings-layer')) {
          this.map.setLayoutProperty('punjab-crossings-layer', 'visibility', this.showCrossings ? 'visible' : 'none');
        }
        if (this.topology) {
          this._renderCityStationAndCrossingMarkers(this.topology);
        }
      }
    });

    document.querySelectorAll('[data-status-filter]').forEach((cb) => {
      cb.addEventListener('change', (e) => {
        const key = e.target.getAttribute('data-status-filter');
        if (!key) return;
        if (e.target.checked) {
          this.statusFilters.add(key);
        } else {
          this.statusFilters.delete(key);
        }
        for (const entry of this.crossingMarkerMap.values()) {
          const live = this.latestCrossingsLive.get(entry.crossing.id);
          const sk = live?.status_key || 'OPEN';
          entry.el.style.display = this.statusFilters.has(sk) ? 'flex' : 'none';
        }
        this._renderCrossingTrafficDots(Array.from(this.latestCrossingsLive.values()));
      });
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('#mapJumpMenuBtn') && !e.target.closest('#mapJumpMenuPanel')) {
        document.getElementById('mapJumpMenuPanel')?.classList.add('hidden');
      }
      if (!e.target.closest('#mapFilterMenuBtn') && !e.target.closest('#mapFilterMenuPanel')) {
        document.getElementById('mapFilterMenuPanel')?.classList.add('hidden');
      }
    });

    document.getElementById('mapToggleLandmarks')?.addEventListener('change', (e) => {
      this.showLandmarks = e.target.checked;
      if (this.activeEngine === 'google' && this.googleEngine) {
        this.googleEngine.setLandmarksVisible(this.showLandmarks, this.topology?.landmarks || []);
      } else if (this.topology) {
        this._renderLandmarkMarkers(this.topology.landmarks || []);
      }
    });
  }

  _clearTrainMarkers() {
    for (const entry of this.trainMarkers.values()) entry.marker.remove();
    this.trainMarkers.clear();
  }

  _renderTomTomHealthBanner(status, message) {
    const el = document.getElementById('tomtomKeyStatusBadge');
    if (el) {
      if (status === 'ok') {
        el.textContent = 'TomTom Traffic: Active';
        el.className = 'px-2.5 py-1.5 rounded-lg bg-white/95 text-emerald-700 border border-emerald-200 shadow-sm text-[11px] font-bold';
      } else if (status === 'missing_key') {
        el.textContent = 'TomTom Key Missing';
        el.className = 'px-2.5 py-1.5 rounded-lg bg-white/95 text-amber-700 border border-amber-200 shadow-sm text-[11px] font-bold';
      } else {
        el.textContent = 'TomTom Traffic Error';
        el.className = 'px-2.5 py-1.5 rounded-lg bg-white/95 text-rose-700 border border-rose-200 shadow-sm text-[11px] font-bold';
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
        ? 'bg-white/95 text-emerald-700 border-emerald-200 shadow-sm'
        : 'bg-white/95 text-amber-700 border-amber-200 shadow-sm';
    pill.className = `inline-flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-bold ${color}`;
    pill.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-current ${state === 'live' ? 'animate-pulse' : ''}"></span><span>${this._escapeHtml(text)}</span>`;
  }

  _showBanner(level, message) {
    const banner = document.getElementById('mapFallbackBanner');
    if (!banner) return;
    banner.classList.remove('hidden');
    banner.className =
      level === 'error'
        ? 'px-4 py-2 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold shadow-md'
        : 'px-4 py-2 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs font-semibold shadow-md';
    banner.innerHTML = `<span>⚠️ ${this._escapeHtml(message)}</span>`;
  }

  _clearWarningBannerIfNoErrors() {
    const banner = document.getElementById('mapFallbackBanner');
    if (banner && !this.tileErrorDetected && !this.googleAlertMessage && !this.mapboxAlertMessage) {
      banner.classList.add('hidden');
    } else if (banner && this.tomtomAlertMessage) {
      this._showBanner('warn', this.tomtomAlertMessage);
    } else if (banner && this.mapboxAlertMessage) {
      this._showBanner('warn', this.mapboxAlertMessage);
    } else if (banner && this.googleAlertMessage) {
      this._showBanner('warn', this.googleAlertMessage);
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
