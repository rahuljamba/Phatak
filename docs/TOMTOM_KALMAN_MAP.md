# TomTom Live Railway Map & 4D Kalman Filter Documentation

## 1. Architecture Overview

The `/admin` **Crossing Map** section (accessible directly inside the `/admin` left sidebar navigation) combines:
- **Google Maps JS API + TomTom Live Traffic (`relative0`)**: Overhead top-down Google MapView (`tilt: 0`, `heading: 0`) collaborated with TomTom live traffic road flow tiles and crowd rings, with automatic fallback to MapLibre Crisp Street (`voyager`) + TomTom Traffic when `GOOGLE_MAPS_API_KEY` is missing or unactivated.
- **TomTom Maps API (Server-Side Proxied)**: Raster base maps (`basic/night` and `basic/main`), `relative0` traffic flow tiles, and Nearby Landmarks POI search, proxied via FastAPI so `TOMTOM_API_KEY` is never exposed in client-side code.
- **OSM Punjab Railway Topology**: 1,005 railway track polylines, 339 stations, and 1,851 crossings loaded from `data/PunjabRailwayTracks.json` and `data/PunjabRailwayCrossings.json`.
- **Platform-Independent Telemetry Engine (`static/js/railway/`)**: Pure ES modules with zero DOM dependencies so the exact Kalman math, track snapping, and train-state schemas can be reused directly or ported 1:1 to `SwiftUIMobileApp`.

---

## 2. Environment & API Configuration

Configure the following environment variables on Render / local `.env`:

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `GOOGLE_MAPS_API_KEY` | Recommended | `""` | Google Maps Platform key (with Maps JavaScript API enabled) used for Google Maps + TomTom collaborative map mode. |
| `TOMTOM_API_KEY` | Recommended | `""` | TomTom Developer API key used server-side by `/apis/admin/map/tiles/*`, `/traffic-tiles/*`, and POI landmarks search. |
| `TRAIN_POLL_INTERVAL_SECONDS` | Optional | `2` | Default WebSocket/polling broadcast interval (clamped `2s`–`30s`). |
| `LIVE_TRAIN_API_URL` | Optional | `""` | External live train GPS feed URL. Falls back to built-in track-following simulator with injected GPS noise if unset. |
| `CROWD_API_URL` | Optional | `""` | External station crowd sensor endpoint. Falls back to built-in crowd telemetry simulator if unset. |

### Admin Map Backend Endpoints

- `GET /admin`: Serves the unified Admin Control Panel (Registered Users + Left Sidebar **Crossing Map** view).
- `GET /apis/admin/map/config`: Returns server TomTom status, `google_maps_configured`, `default_style`, available Punjab cities, poll interval, and Kalman parameters.
- `GET /apis/admin/map/google-health`: Probes Google Maps Static API to verify whether `GOOGLE_MAPS_API_KEY` has Maps API activated.
- `GET /apis/admin/map/tomtom-health`: Actively probes TomTom Map Display API to verify API key validity.
- `GET /apis/admin/map/tiles/{style}/{z}/{x}/{y}.png`: Authenticated TomTom raster tile proxy (`style` = `night` or `main`), cached in memory.
- `GET /apis/admin/map/topology?city=Ludhiana`: Returns selected city center, stations, OSM railway tracks, crossings, and nearby landmarks.
- `GET /apis/admin/map/live?city=Ludhiana`: Returns live train raw GPS coordinates and per-station crowd levels.
- `WS /ws/admin/map?token=<admin_jwt>&city=Ludhiana&interval=5`: Real-time WebSocket stream supporting `ping`, `set_city`, `pause`, `resume`, `set_interval`, and `refresh`.

---

## 3. Kalman Filter Model & Parameters

Implemented in `static/js/railway/kalmanFilter.js` (`updateTrainPosition`):

### State Vector
```text
State = [latitude, longitude, velocityLatitude, velocityLongitude]
```
- `latitude`, `longitude`: WGS84 degrees
- `velocityLatitude`, `velocityLongitude`: degrees / second

### Default Tuning Parameters (`DEFAULT_KALMAN_CONFIG`)

| Parameter | Default | Role |
| --- | --- | --- |
| `processNoisePosVarPerSec` | `1.5e-11` | Position drift variance per second in $Q(\Delta t)$. |
| `processNoiseVelVarPerSec` | `2.5e-10` | Velocity variance per second; allows smooth acceleration/curves. |
| `minAccuracyMeters` | `5` | Minimum GPS measurement $\sigma$ floor to avoid over-fitting jitter. |
| `defaultAccuracyMeters` | `25` | Fallback accuracy when feed omits horizontal accuracy. |
| `poorAccuracyThresholdMeters` | `75` | Above this accuracy radius, UI flags `Location accuracy is low` and Kalman lowers measurement weight. |
| `maxRealisticSpeedKmh` | `165` | Physical rail speed sanity limit. Spikes above this threshold are down-weighted. |
| `outlierHardRejectMultiplier` | `2.2` | Spikes exceeding `363 km/h` implied speed (over >350m jump) are hard-rejected; prediction state is retained. |
| `trackUncertainThresholdMeters` | `250` | Maximum distance from filtered point to nearest track before flagging `Location uncertain`. |
| `maxPredictionHoldSeconds` | `45` | Maximum $\Delta t$ cap for prediction step during delayed GPS updates. |

---

## 4. Track Matching & Crowd Visualization Rules

1. **Track Snapping (`static/js/railway/trackMatcher.js`)**:
   - Projects filtered `[lat, lon]` onto every segment of loaded railway polylines using equirectangular metric scaling (`projectPointOntoSegment`).
   - Aligns track segment azimuth with the train's travel velocity (`angularDifferenceDeg`) to prevent 180-degree marker flips.
   - Marks `locationUncertain: true` if distance exceeds `250m`.
2. **Crowd Levels**:
   - **Green (`#10B981`)**: `< 40%` — Low crowd
   - **Yellow (`#F59E0B`)**: `40%–70%` — Medium crowd
   - **Red (`#EF4444`)**: `> 70%` — High crowd
   - **Gray (`#94A3B8`)**: Sensor unavailable / offline

---

## 5. Web-to-Mobile Reusability Guide

To port this validated logic into `SwiftUIMobileApp`:
1. Keep the exact module boundaries:
   - `geoUtils.js` -> `GeoMath.swift`
   - `kalmanFilter.js` -> `TrainKalmanFilter.swift` (same 4D `[lat, lon, vLat, vLon]` matrix constants and `DEFAULT_KALMAN_CONFIG` values)
   - `trackMatcher.js` -> `RailwayTrackMatcher.swift` (consumes the same `PunjabRailwayTracks.json` coordinates)
   - `trainStateManager.js` -> `TrainTelemetryStore.swift`
2. Consume the identical JSON schema from `/apis/admin/map/live` or shared WebSocket telemetry payloads so both Web and iOS render matching snapped train coordinates, bearings, and speeds.
