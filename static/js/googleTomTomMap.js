/**
 * Google Maps + TomTom Traffic & Crowd Collaborating Engine
 *
 * Uses official Google Maps JavaScript API as the base map, collaborated with:
 * - TomTom Live Road Traffic Flow Tiles (relative0) layered over Google roads
 * - TomTom Station Crowd Circles (Green / Yellow / Red / Gray)
 * - Unbroken Full Punjab Railway Track Polylines (1,005 segments)
 * - Circular Photo Pins for Phataks, Heritage Stations, and 60fps Kalman-Tracked Trains
 * - Strict 12:00 Overhead Top-Down Camera (tilt: 0, heading: 0)
 */

function createFramedCircleDataUrl(imageUrl, ringColor = '#f59e0b', size = 64) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const c = size / 2;
        const r = c - 4;

        ctx.beginPath();
        ctx.arc(c, c, r + 1.5, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();

        ctx.save();
        ctx.beginPath();
        ctx.arc(c, c, r - 1.5, 0, Math.PI * 2);
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(img, 3, 3, size - 6, size - 6);
        ctx.restore();

        ctx.beginPath();
        ctx.arc(c, c, r, 0, Math.PI * 2);
        ctx.lineWidth = 3.5;
        ctx.strokeStyle = ringColor;
        ctx.stroke();

        resolve(canvas.toDataURL('image/png'));
      } catch (_) {
        resolve(imageUrl);
      }
    };
    img.onerror = () => resolve(imageUrl);
    img.src = imageUrl;
  });
}

let googleScriptPromise = null;
let googleAuthFailed = false;

export function loadGoogleMapsApi(apiKey, onAuthFailure) {
  if (!apiKey) {
    return Promise.reject(new Error('GOOGLE_MAPS_API_KEY missing'));
  }
  if (googleAuthFailed) {
    return Promise.reject(new Error('Google Maps authentication failed previously'));
  }
  if (window.google && window.google.maps && window.google.maps.Map) {
    return Promise.resolve(window.google.maps);
  }
  if (googleScriptPromise) {
    return googleScriptPromise;
  }

  googleScriptPromise = new Promise((resolve, reject) => {
    window.gm_authFailure = () => {
      googleAuthFailed = true;
      if (typeof onAuthFailure === 'function') {
        onAuthFailure();
      }
      reject(new Error('Google Maps API key rejected or Maps JS API / Billing not enabled.'));
    };

    const callbackName = '__phatakGoogleMapsReady';
    window[callbackName] = () => {
      delete window[callbackName];
      if (googleAuthFailed) return;
      resolve(window.google.maps);
    };

    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&callback=${callbackName}&v=weekly`;
    script.async = true;
    script.defer = true;
    script.onerror = () => reject(new Error('Failed to load Google Maps JS SDK'));
    document.head.appendChild(script);
  });

  return googleScriptPromise;
}

/**
 * Custom HTML OverlayView for smooth 60fps Train Photo + Rotating Arrow + Label on Google Maps
 */
function createTrainDomOverlayClass(gmaps) {
  return class TrainDomOverlay extends gmaps.OverlayView {
    constructor(lat, lng, htmlContent, onClick) {
      super();
      this.latLng = new gmaps.LatLng(lat, lng);
      this.htmlContent = htmlContent;
      this.onClick = onClick;
      this.div = null;
    }

    onAdd() {
      const div = document.createElement('div');
      div.style.position = 'absolute';
      div.style.transform = 'translate(-50%, -50%)';
      div.style.cursor = 'pointer';
      div.style.zIndex = '40';
      div.innerHTML = this.htmlContent;
      div.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.onClick) this.onClick();
      });
      this.div = div;
      const panes = this.getPanes();
      panes.overlayMouseTarget.appendChild(div);
    }

    draw() {
      if (!this.div) return;
      const proj = this.getProjection();
      if (!proj) return;
      const point = proj.fromLatLngToDivPixel(this.latLng);
      if (point) {
        this.div.style.left = `${point.x}px`;
        this.div.style.top = `${point.y}px`;
      }
    }

    onRemove() {
      if (this.div && this.div.parentNode) {
        this.div.parentNode.removeChild(this.div);
      }
      this.div = null;
    }

    setPosition(lat, lng) {
      this.latLng = new gmaps.LatLng(lat, lng);
      this.draw();
    }

    setHtml(htmlContent) {
      this.htmlContent = htmlContent;
      if (this.div) {
        this.div.innerHTML = htmlContent;
      }
    }
  };
}

export class GoogleTomTomMapEngine {
  constructor(containerId, options = {}) {
    this.containerId = containerId;
    this.getToken = options.getToken || (() => '');
    this.showTraffic = options.showTraffic !== false;
    this.showCrossings = options.showCrossings !== false;
    this.showLandmarks = options.showLandmarks !== false;
    this.onSelectTrain = options.onSelectTrain || (() => {});

    this.gmaps = null;
    this.map = null;
    this.infoWindow = null;
    this.tomtomTrafficOverlay = null;
    this.TrainOverlayClass = null;

    this.trackPolylines = [];
    this.selectedRoutePolyline = null;
    this.crowdCircles = [];
    this.stationMarkers = [];
    this.crossingMarkers = [];
    this.landmarkMarkers = [];
    this.trainOverlays = new Map();

    this.phatakIconUrl = '/static/images/phatak_gate.png';
    this.stationIconUrl = '/static/images/old_station.png';

    this.punjabNetwork = null;
    this.latestCrowd = [];
    this.listeners = [];
  }

  async init(apiKey, centerLat = 30.91225, centerLon = 75.84938, onAuthFailure) {
    this.gmaps = await loadGoogleMapsApi(apiKey, onAuthFailure);
    this.TrainOverlayClass = createTrainDomOverlayClass(this.gmaps);

    const [phatakFramed, stationFramed] = await Promise.all([
      createFramedCircleDataUrl('/static/images/phatak_gate.png', '#f59e0b', 64),
      createFramedCircleDataUrl('/static/images/old_station.png', '#0284c7', 72),
    ]);
    this.phatakIconUrl = phatakFramed;
    this.stationIconUrl = stationFramed;

    const container = document.getElementById(this.containerId);
    if (!container) return;

    this.map = new this.gmaps.Map(container, {
      center: { lat: centerLat, lng: centerLon },
      zoom: 13,
      tilt: 0,
      heading: 0,
      mapTypeId: 'roadmap',
      disableDefaultUI: true,
      zoomControl: false,
      rotateControl: false,
      streetViewControl: false,
      fullscreenControl: false,
      gestureHandling: 'greedy',
    });

    this.infoWindow = new this.gmaps.InfoWindow();

    // TomTom Live Road Traffic Flow Tile Layer layered directly over Google Maps
    this.tomtomTrafficOverlay = new this.gmaps.ImageMapType({
      getTileUrl: (coord, zoom) => {
        const token = encodeURIComponent(this.getToken() || '');
        return `/apis/admin/map/traffic-tiles/${zoom}/${coord.x}/${coord.y}.png?token=${token}`;
      },
      tileSize: new this.gmaps.Size(256, 256),
      name: 'TomTom Live Traffic',
      maxZoom: 20,
      minZoom: 6,
      opacity: 0.92,
    });

    if (this.showTraffic) {
      this.map.overlayMapTypes.insertAt(0, this.tomtomTrafficOverlay);
    }

    this.listeners.push(
      this.map.addListener('idle', () => {
        this._renderViewportCrossingsAndStations();
      })
    );
  }

  destroy() {
    for (const l of this.listeners) {
      try { this.gmaps?.event?.removeListener(l); } catch (_) {}
    }
    this.listeners = [];
    for (const p of this.trackPolylines) p.setMap(null);
    this.trackPolylines = [];
    if (this.selectedRoutePolyline) this.selectedRoutePolyline.setMap(null);
    for (const c of this.crowdCircles) c.setMap(null);
    for (const m of this.stationMarkers) m.setMap(null);
    for (const m of this.crossingMarkers) m.setMap(null);
    for (const m of this.landmarkMarkers) m.setMap(null);
    for (const t of this.trainOverlays.values()) t.overlay.setMap(null);
    this.trainOverlays.clear();

    const container = document.getElementById(this.containerId);
    if (container) container.innerHTML = '';
    this.map = null;
  }

  zoomIn() {
    if (this.map) this.map.setZoom((this.map.getZoom() || 12) + 1);
  }

  zoomOut() {
    if (this.map) this.map.setZoom((this.map.getZoom() || 12) - 1);
  }

  resize() {
    if (this.map && this.gmaps) {
      this.gmaps.event.trigger(this.map, 'resize');
    }
  }

  flyTo(lat, lon, zoom = 13) {
    if (!this.map) return;
    this.map.panTo({ lat, lng: lon });
    this.map.setZoom(zoom);
  }

  setTrafficVisible(visible) {
    this.showTraffic = visible;
    if (!this.map || !this.tomtomTrafficOverlay) return;
    this.map.overlayMapTypes.clear();
    if (visible) {
      this.map.overlayMapTypes.insertAt(0, this.tomtomTrafficOverlay);
    }
  }

  setCrossingsVisible(visible) {
    this.showCrossings = visible;
    this._renderViewportCrossingsAndStations();
  }

  setLandmarksVisible(visible, landmarks = []) {
    this.showLandmarks = visible;
    this.renderLandmarks(landmarks);
  }

  renderPunjabNetwork(net) {
    this.punjabNetwork = net;
    if (!this.map || !net) return;

    for (const p of this.trackPolylines) p.setMap(null);
    this.trackPolylines = [];

    for (const t of net.tracks || []) {
      const path = (t.coords || []).map(([lat, lng]) => ({ lat, lng }));
      if (path.length < 2) continue;
      const line = new this.gmaps.Polyline({
        path,
        geodesic: false,
        strokeColor: '#1d4ed8',
        strokeOpacity: 0.9,
        strokeWeight: 3,
        map: this.map,
        zIndex: 5,
      });
      this.trackPolylines.push(line);
    }

    this._renderViewportCrossingsAndStations();
  }

  _renderViewportCrossingsAndStations() {
    if (!this.map || !this.punjabNetwork) return;
    const zoom = this.map.getZoom() || 12;
    const bounds = this.map.getBounds();

    // Stations
    for (const m of this.stationMarkers) m.setMap(null);
    this.stationMarkers = [];

    if (zoom >= 6.5) {
      for (const st of this.punjabNetwork.stations || []) {
        if (bounds && !bounds.contains({ lat: st.latitude, lng: st.longitude })) continue;
        const marker = new this.gmaps.Marker({
          position: { lat: st.latitude, lng: st.longitude },
          map: this.map,
          title: `${st.name} (${st.code})`,
          icon: {
            url: this.stationIconUrl,
            scaledSize: new this.gmaps.Size(32, 32),
            anchor: new this.gmaps.Point(16, 16),
          },
          label:
            zoom >= 10
              ? {
                  text: zoom >= 12 ? `${st.name} (${st.code})` : st.code,
                  color: '#0f172a',
                  fontSize: '11px',
                  fontWeight: 'bold',
                }
              : undefined,
          zIndex: 20,
        });
        marker.addListener('click', () => {
          const crowd = this.latestCrowd.find((c) => c.station_code === st.code);
          const crowdHtml = crowd
            ? `<div style="margin-top:4px;padding:2px 6px;border-radius:4px;font-weight:700;font-size:11px;background:${crowd.color_hex}25;color:${crowd.color_hex}">Crowd: ${crowd.label} ${crowd.score_percent != null ? `(${crowd.score_percent}%)` : ''}</div>`
            : '';
          this.infoWindow.setContent(`
            <div style="font-family:sans-serif;max-width:230px;color:#0f172a;">
              <div style="display:flex;align-items:center;gap:8px;">
                <img src="/static/images/old_station.png" style="width:40px;height:40px;border-radius:8px;object-fit:cover;border:1px solid #0284c7;" />
                <div>
                  <div style="font-weight:800;color:#0369a1;font-size:12px;">🚉 ${st.name} (${st.code})</div>
                  <div style="font-size:11px;color:#475569;">${st.city} • ${st.platforms || 2} Platforms</div>
                </div>
              </div>
              ${crowdHtml}
            </div>
          `);
          this.infoWindow.open(this.map, marker);
        });
        this.stationMarkers.push(marker);
      }
    }

    // Phatak Crossings (single-line short names, capped cleanly in viewport for 60fps)
    for (const m of this.crossingMarkers) m.setMap(null);
    this.crossingMarkers = [];

    if (this.showCrossings && zoom >= 10.2) {
      let rendered = 0;
      for (const cr of this.punjabNetwork.crossings || []) {
        if (bounds && !bounds.contains({ lat: cr.latitude, lng: cr.longitude })) continue;
        if (rendered++ > 180) break;

        const shortName = cr.short_name || cr.official_lc_no || 'Phatak';
        const marker = new this.gmaps.Marker({
          position: { lat: cr.latitude, lng: cr.longitude },
          map: this.map,
          title: cr.local_name || shortName,
          icon: {
            url: this.phatakIconUrl,
            scaledSize: new this.gmaps.Size(28, 28),
            anchor: new this.gmaps.Point(14, 14),
            labelOrigin: new this.gmaps.Point(14, 36),
          },
          label:
            zoom >= 11.2
              ? {
                  text: shortName,
                  color: '#7c2d12',
                  fontSize: '10px',
                  fontWeight: 'bold',
                }
              : undefined,
          zIndex: 15,
        });

        marker.addListener('click', () => {
          this.infoWindow.setContent(`
            <div style="font-family:sans-serif;max-width:230px;color:#0f172a;">
              <div style="display:flex;align-items:center;gap:8px;">
                <img src="/static/images/phatak_gate.png" style="width:40px;height:40px;border-radius:8px;object-fit:cover;border:1px solid #d97706;" />
                <div>
                  <div style="font-weight:800;color:#92400e;font-size:12px;">🚧 ${cr.local_name || shortName}</div>
                  <div style="font-size:11px;color:#475569;">${cr.official_lc_no || ''} • ${cr.city || ''}</div>
                </div>
              </div>
              <div style="font-size:11px;margin-top:4px;"><b>Gate:</b> ${cr.status || 'Manned'}</div>
              <div style="font-size:10px;color:#047857;font-weight:600;">TomTom live road traffic overlaid on adjoining roads</div>
            </div>
          `);
          this.infoWindow.open(this.map, marker);
        });
        this.crossingMarkers.push(marker);
      }
    }
  }

  renderCrowdCircles(crowdItems = []) {
    this.latestCrowd = crowdItems;
    if (!this.map) return;

    for (const c of this.crowdCircles) c.setMap(null);
    this.crowdCircles = [];

    for (const item of crowdItems) {
      const circle = new this.gmaps.Circle({
        strokeColor: item.color_hex || '#94A3B8',
        strokeOpacity: 0.9,
        strokeWeight: 2,
        fillColor: item.color_hex || '#94A3B8',
        fillOpacity: 0.24,
        map: this.map,
        center: { lat: item.latitude, lng: item.longitude },
        radius: 420,
        zIndex: 8,
      });
      this.crowdCircles.push(circle);
    }
  }

  renderLandmarks(landmarks = []) {
    for (const m of this.landmarkMarkers) m.setMap(null);
    this.landmarkMarkers = [];
    if (!this.map || !this.showLandmarks) return;

    for (const lm of landmarks) {
      const marker = new this.gmaps.Marker({
        position: { lat: lm.latitude, lng: lm.longitude },
        map: this.map,
        title: lm.name,
        label: { text: lm.icon || '📍', fontSize: '15px' },
        icon: {
          path: this.gmaps.SymbolPath.CIRCLE,
          scale: 11,
          fillColor: '#ffffff',
          fillOpacity: 0.95,
          strokeColor: '#4f46e5',
          strokeWeight: 2,
        },
        zIndex: 12,
      });
      marker.addListener('click', () => {
        this.infoWindow.setContent(`
          <div style="font-family:sans-serif;font-size:12px;color:#0f172a;">
            <div style="font-weight:700;">${lm.name}</div>
            <div style="font-size:11px;color:#475569;">${lm.category} • ${lm.source}</div>
          </div>
        `);
        this.infoWindow.open(this.map, marker);
      });
      this.landmarkMarkers.push(marker);
    }
  }

  renderSelectedRoute(routeCoords = []) {
    if (!this.map) return;
    if (this.selectedRoutePolyline) {
      this.selectedRoutePolyline.setMap(null);
      this.selectedRoutePolyline = null;
    }
    if (!Array.isArray(routeCoords) || routeCoords.length < 2) return;

    this.selectedRoutePolyline = new this.gmaps.Polyline({
      path: routeCoords.map(([lat, lng]) => ({ lat, lng })),
      geodesic: false,
      strokeColor: '#f59e0b',
      strokeOpacity: 0.95,
      strokeWeight: 5.5,
      map: this.map,
      zIndex: 10,
    });
  }

  syncTrains(trains, buildHtmlFn, pollIntervalSec = 2) {
    if (!this.map || !this.TrainOverlayClass) return;
    const nowMs = performance.now();
    const durationMs = Math.max(1200, pollIntervalSec * 1000 * 1.05);
    const activeIds = new Set();

    for (const tr of trains) {
      activeIds.add(tr.trainNumber);
      const pos = tr.trackLocation || tr.filteredLocation;
      if (!pos) continue;

      const html = buildHtmlFn(tr);
      let entry = this.trainOverlays.get(tr.trainNumber);

      if (!entry) {
        const overlay = new this.TrainOverlayClass(pos.latitude, pos.longitude, html, () => {
          this.onSelectTrain(tr);
        });
        overlay.setMap(this.map);
        this.trainOverlays.set(tr.trainNumber, {
          overlay,
          train: tr,
          startLat: pos.latitude,
          startLng: pos.longitude,
          currentLat: pos.latitude,
          currentLng: pos.longitude,
          targetLat: pos.latitude,
          targetLng: pos.longitude,
          startTimeMs: nowMs,
          durationMs,
        });
      } else {
        entry.startLat = entry.currentLat;
        entry.startLng = entry.currentLng;
        entry.targetLat = pos.latitude;
        entry.targetLng = pos.longitude;
        entry.startTimeMs = nowMs;
        entry.durationMs = durationMs;
        entry.train = tr;
        entry.overlay.setHtml(html);
      }
    }

    for (const [id, entry] of this.trainOverlays.entries()) {
      if (!activeIds.has(id)) {
        entry.overlay.setMap(null);
        this.trainOverlays.delete(id);
      }
    }
  }

  stepAnimation(nowMs) {
    for (const entry of this.trainOverlays.values()) {
      const t = Math.min(1.0, Math.max(0.0, (nowMs - entry.startTimeMs) / Math.max(1, entry.durationMs)));
      const lat = entry.startLat + (entry.targetLat - entry.startLat) * t;
      const lng = entry.startLng + (entry.targetLng - entry.startLng) * t;
      if (Math.abs(lat - entry.currentLat) > 1e-8 || Math.abs(lng - entry.currentLng) > 1e-8) {
        entry.currentLat = lat;
        entry.currentLng = lng;
        entry.overlay.setPosition(lat, lng);
      }
    }
  }

  openTrainInfoPopup(tr, lat, lng) {
    if (!this.map || !this.infoWindow) return;
    this.infoWindow.setPosition({ lat, lng });
    this.infoWindow.setContent(`
      <div style="font-family:sans-serif;max-width:240px;color:#0f172a;">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
          <img src="/static/images/indian_train.png" style="width:40px;height:40px;border-radius:8px;object-fit:cover;border:1px solid #dc2626;" />
          <div>
            <div style="font-weight:800;color:#b91c1c;font-size:12px;">🚆 #${tr.trainNumber} • ${tr.trainName}</div>
            <div style="font-size:11px;color:#475569;">${tr.routeStatus}</div>
          </div>
        </div>
        <div style="font-size:11px;"><b>Speed / Dir:</b> ${tr.speedKmh} km/h • ${tr.directionLabel}</div>
        <div style="font-size:11px;"><b>Nearest:</b> ${tr.currentStation}</div>
        <div style="font-size:11px;"><b>Next:</b> ${tr.nextStation}</div>
        <div style="font-size:10px;color:#64748b;margin-top:3px;">Kalman Snap: ${tr.trackDistanceMeters ?? '--'}m • Google Maps + TomTom Traffic</div>
      </div>
    `);
    this.infoWindow.open(this.map);
  }
}
