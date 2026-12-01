import assert from 'node:assert/strict';
import {
  haversineDistanceMeters,
  calculateBearingDeg,
  compassDirectionFromBearing,
  projectPointOntoSegment,
} from './static/js/railway/geoUtils.js';
import {
  createInitialTrainState,
  kalmanPredict,
  kalmanUpdate,
  updateTrainPosition,
} from './static/js/railway/kalmanFilter.js';
import { snapToNearestRailwayTrack, matchTrainToRoute } from './static/js/railway/trackMatcher.js';
import { TrainStateManager } from './static/js/railway/trainStateManager.js';

const sampleTracks = [
  {
    id: 'TRK-LDH-01',
    name: 'Ludhiana - Jalandhar Main Line',
    coords: [
      [30.9000, 75.8400],
      [30.9100, 75.8500],
      [30.9200, 75.8600],
    ],
  },
];

const routeStations = [
  { code: 'MG', name: 'Model Gram', latitude: 30.9000, longitude: 75.8400 },
  { code: 'LDH', name: 'Ludhiana Jn', latitude: 30.9100, longitude: 75.8500 },
  { code: 'PHR', name: 'Phillaur Jn', latitude: 30.9200, longitude: 75.8600 },
];

// 1. Geo Utils sanity
const dist = haversineDistanceMeters(30.9000, 75.8400, 30.9100, 75.8500);
assert(dist > 1200 && dist < 1700, `Expected ~1460m, got ${dist}`);
const bearing = calculateBearingDeg(30.9000, 75.8400, 30.9100, 75.8500);
assert(bearing > 35 && bearing < 50, `Expected NE bearing, got ${bearing}`);
assert.equal(compassDirectionFromBearing(bearing), 'NE');

// 2. Track Snapping
const offTrack = { latitude: 30.9105, longitude: 75.8495 };
const snapped = snapToNearestRailwayTrack(offTrack, sampleTracks, { preferredBearingDeg: 40 });
assert.equal(snapped.isOnTrack, true);
assert.equal(snapped.locationUncertain, false);
assert(snapped.distanceToTrackMeters < 100);

// Far away coordinate (> 250m) should trigger Location uncertain
const farPoint = { latitude: 30.9500, longitude: 75.9200 };
const farSnap = snapToNearestRailwayTrack(farPoint, sampleTracks, { uncertainThresholdMeters: 250 });
assert.equal(farSnap.locationUncertain, true);
assert.equal(farSnap.isOnTrack, false);
assert.equal(farSnap.statusMessage, 'Location uncertain');

// 3. Kalman noise reduction & accuracy weighting
const t0 = 1000;
let state = updateTrainPosition(
  { latitude: 30.9000, longitude: 75.8400, accuracy: 10, speedKmh: 65, headingDeg: 40 },
  t0,
  null,
  sampleTracks
);
assert(state !== null);

const highAccUpdate = updateTrainPosition(
  { latitude: 30.9012, longitude: 75.8412, accuracy: 8 },
  t0 + 5,
  state,
  sampleTracks
);
const lowAccUpdate = updateTrainPosition(
  { latitude: 30.9012, longitude: 75.8412, accuracy: 150 },
  t0 + 5,
  state,
  sampleTracks
);
assert(
  highAccUpdate.measurementWeight > lowAccUpdate.measurementWeight,
  `High accuracy should give larger gain (${highAccUpdate.measurementWeight} vs ${lowAccUpdate.measurementWeight})`
);

// 4. Outlier rejection (teleport jump of ~11km in 2 seconds)
const outlierResult = updateTrainPosition(
  { latitude: 31.0000, longitude: 75.9500, accuracy: 15 },
  t0 + 7,
  highAccUpdate,
  sampleTracks
);
assert.equal(outlierResult.outlierAction, 'reject');
assert.equal(outlierResult.isPredicted, true);
assert.equal(outlierResult.gpsQualityStatus, 'outlier_rejected');
assert(
  haversineDistanceMeters(
    outlierResult.filteredLocation.latitude,
    outlierResult.filteredLocation.longitude,
    30.9012,
    75.8412
  ) < 500,
  'Filtered position must ignore unrealistic 11km jump'
);

// 5. Missing/delayed GPS prediction step
const delayedResult = updateTrainPosition(
  { gpsDelayed: true },
  t0 + 12,
  highAccUpdate,
  sampleTracks
);
assert.equal(delayedResult.isPredicted, true);
assert.equal(delayedResult.gpsQualityStatus, 'delayed');
assert.equal(delayedResult.trackMatch.isOnTrack, true);

// 6. TrainStateManager integration + route matching
const mgr = new TrainStateManager();
const batch1 = mgr.processBatch(
  [
    {
      train_number: '12013',
      train_name: 'Amritsar Shatabdi',
      raw_latitude: 30.9052,
      raw_longitude: 75.8454,
      gps_accuracy_meters: 15,
      raw_speed_kmh: 78,
      heading_deg: 41,
      route_name: 'Ludhiana Corridor',
      route_status: 'On Time',
      route_stations: routeStations,
      route_coordinates: sampleTracks[0].coords,
    },
  ],
  t0,
  sampleTracks
);
assert.equal(batch1.length, 1);
assert.equal(batch1[0].isOnTrack, true);
assert(batch1[0].nextStation.includes('Ludhiana') || batch1[0].nextStation.includes('Phillaur'));

console.log('ALL KALMAN FILTER, TRACK SNAPPING & STATE MANAGER TESTS PASSED!');
