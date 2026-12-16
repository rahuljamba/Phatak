"""
Phatak Punjab Live Railway Map Backend Service
Provides:
- Server-side TomTom Maps Tile & Landmark Proxy (keeps TOMTOM_API_KEY out of frontend)
- Punjab City Railway Topology (Stations, OSM Tracks, Level Crossings, Landmarks)
- Live Train Telemetry Feed (External API / Track-Following Simulated GPS with realistic noise)
- Crowd Level Telemetry Provider (Green / Yellow / Red / Gray states)
- Authenticated Admin REST APIs + Real-Time WebSocket Stream (/ws/admin/map)
"""

import asyncio
import json
import logging
import math
import os
import time
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import httpx
from fastapi import APIRouter, Header, HTTPException, Query, WebSocket, WebSocketDisconnect, status
from fastapi.responses import JSONResponse, Response

from auth import decode_access_token

logger = logging.getLogger("phatak_railway_map")

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
TRACKS_PATH = DATA_DIR / "PunjabRailwayTracks.json"
CROSSINGS_PATH = DATA_DIR / "PunjabRailwayCrossings.json"

# Environment-driven configuration (NEVER hardcode secrets in frontend code)
TOMTOM_API_KEY = os.environ.get("TOMTOM_API_KEY", "").strip()
MAPBOX_ACCESS_TOKEN = os.environ.get("MAPBOX_ACCESS_TOKEN", "").strip()
GOOGLE_MAPS_API_KEY = os.environ.get("GOOGLE_MAPS_API_KEY", "").strip()
TRAIN_POLL_INTERVAL_SECONDS = max(2, int(os.environ.get("TRAIN_POLL_INTERVAL_SECONDS", "2")))
CROWD_API_URL = os.environ.get("CROWD_API_URL", "").strip()
LIVE_TRAIN_API_URL = os.environ.get("LIVE_TRAIN_API_URL", "").strip()

TOMTOM_TILE_BASE = "https://api.tomtom.com/map/1/tile/basic"
TOMTOM_TRAFFIC_TILE_BASE = "https://api.tomtom.com/traffic/map/4/tile/flow/relative0"
TOMTOM_NEARBY_BASE = "https://api.tomtom.com/search/2/nearbySearch/.json"
MAPBOX_STYLES_TILE_BASE = "https://api.mapbox.com/styles/v1/mapbox"
MAPBOX_TILE_STYLES = {
    "mapbox-light": "light-v11",
    "mapbox-3d": "streets-v12",
    "mapbox-streets": "streets-v12",
    "mapbox-nav": "navigation-day-v1",
    "mapbox-satellite": "satellite-streets-v12",
}

router = APIRouter(prefix="/apis/admin/map", tags=["Admin Live Railway Map"])
tracks_router = APIRouter(prefix="/apis", tags=["Progressive Railway Tracks"])

# Runtime caches
_tile_cache: "OrderedDict[str, Tuple[float, bytes]]" = OrderedDict()
_TILE_CACHE_MAX = 300
_TILE_CACHE_TTL_SEC = 1800

_landmark_cache: Dict[str, Tuple[float, List[Dict[str, Any]]]] = {}
_LANDMARK_CACHE_TTL_SEC = 1800

_tomtom_runtime_status: Dict[str, Any] = {
    "status": "ok" if TOMTOM_API_KEY else "missing_key",
    "message": (
        "TomTom API key configured on server."
        if TOMTOM_API_KEY
        else "TOMTOM_API_KEY environment variable is not set. Map tiles will use fallback mode until configured."
    ),
    "last_checked": None,
}

# Popular Punjab Rail Hubs to display at the top of the city selector
FEATURED_CITIES = [
    "Dhariwal",
    "Ludhiana",
    "Amritsar",
    "Jalandhar",
    "Bathinda",
    "Patiala",
    "Firozpur",
    "Pathankot",
    "Dhariwal",
    "Mohali",
    "Sirhind",
    "Dhuri",
    "Moga",
    "Abohar",
    "Phagwara",
    "Batala",
    "Rajpura",
]

# Real Punjab express/passenger trains mapped to corridors
PUNJAB_CORRIDOR_TRAINS = [
    {
        "train_number": "12013",
        "train_name": "New Delhi - Amritsar Shatabdi Express",
        "train_type": "Shatabdi",
        "base_speed_kmh": 88.0,
        "route_status": "On Time",
        "corridor_hint": "LDH-ASR",
    },
    {
        "train_number": "14712",
        "train_name": "Shri Ganganagar - Haridwar Intercity",
        "train_type": "Intercity",
        "base_speed_kmh": 64.0,
        "route_status": "On Time",
        "corridor_hint": "BTI-PTA",
    },
    {
        "train_number": "12421",
        "train_name": "Hazur Sahib Nanded - Amritsar SF Express",
        "train_type": "Superfast",
        "base_speed_kmh": 76.0,
        "route_status": "Delayed (8m)",
        "corridor_hint": "DUI-LDH",
    },
    {
        "train_number": "18101",
        "train_name": "Tatanagar - Jammu Tawi Muri Express",
        "train_type": "Express",
        "base_speed_kmh": 62.0,
        "route_status": "On Time",
        "corridor_hint": "PTK-JUC",
    },
]


# ============================================================================
# Geospatial Helpers
# ============================================================================

def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)
    a = (
        math.sin(d_lat / 2) ** 2
        + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(d_lon / 2) ** 2
    )
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    if abs(lat1 - lat2) < 1e-8 and abs(lon1 - lon2) < 1e-8:
        return 0.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


# ============================================================================
# Railway Dataset Loader & Indexer
# ============================================================================

def short_phatak_name(local_name: Optional[str], official_lc_no: Optional[str], city: str = "") -> str:
    """Produces a concise single-line Phatak label suitable for overhead map rendering."""
    raw = (local_name or "").strip()
    if "/" in raw:
        parts = [p.strip() for p in raw.split("/") if p.strip()]
        raw = parts[-1] if len(parts[-1]) <= 22 else parts[0]
    raw = raw.replace(" Railway Crossing", "").replace(" Crossing", "").replace(" Phatak", "").strip()
    if raw.endswith("#1") or raw.endswith("#2"):
        raw = raw[:-2].strip()
    if not raw:
        raw = f"{city} {(official_lc_no or 'Phatak').strip()}".strip()
    if len(raw) > 22:
        raw = raw[:20].rstrip() + ".."
    return raw


def simplify_coords_rdp(coords: List[List[float]], epsilon: float) -> List[List[float]]:
    """Ramer-Douglas-Peucker polyline simplification preserving junction endpoints."""
    if len(coords) <= 2 or epsilon <= 0.0:
        return coords

    def _rdp_slice(start: int, end: int, keep: List[bool]) -> None:
        if end - start <= 1:
            return
        ax, ay = coords[start]
        bx, by = coords[end]
        dx, dy = bx - ax, by - ay
        denom = math.hypot(dx, dy)
        max_dist = -1.0
        max_idx = -1
        for i in range(start + 1, end):
            px, py = coords[i]
            if denom < 1e-12:
                d = math.hypot(px - ax, py - ay)
            else:
                d = abs(dy * px - dx * py + bx * ay - by * ax) / denom
            if d > max_dist:
                max_dist = d
                max_idx = i
        if max_dist > epsilon and max_idx != -1:
            keep[max_idx] = True
            _rdp_slice(start, max_idx, keep)
            _rdp_slice(max_idx, end, keep)

    n = len(coords)
    keep = [False] * n
    keep[0] = True
    keep[-1] = True
    _rdp_slice(0, n - 1, keep)
    return [coords[i] for i in range(n) if keep[i]]


class RailwayTopologyStore:
    """Loads Punjab OSM tracks, stations, and crossings once at startup."""

    def __init__(self) -> None:
        self.tracks: List[Dict[str, Any]] = []
        self.crossings: List[Dict[str, Any]] = []
        self.stations: List[Dict[str, Any]] = []
        self.city_centers: Dict[str, Tuple[float, float]] = {}
        self.available_cities: List[str] = []
        self.loaded = False
        self._load()

    def _load(self) -> None:
        try:
            if TRACKS_PATH.exists():
                with open(TRACKS_PATH, "r", encoding="utf-8") as f:
                    raw_tracks = json.load(f)
                    for idx, t in enumerate(raw_tracks):
                        coords = t.get("coords") or []
                        if len(coords) >= 2:
                            lats = [c[0] for c in coords]
                            lons = [c[1] for c in coords]
                            self.tracks.append({
                                "id": str(t.get("id", f"track-{idx}")),
                                "name": t.get("name") or "Punjab Broad Gauge Rail",
                                "coords": coords,
                                "coords_med": simplify_coords_rdp(coords, 0.0008),
                                "coords_low": simplify_coords_rdp(coords, 0.0022),
                                "min_lat": min(lats),
                                "max_lat": max(lats),
                                "min_lon": min(lons),
                                "max_lon": max(lons),
                            })

            station_map: Dict[str, Dict[str, Any]] = {}
            city_coords: Dict[str, List[Tuple[float, float]]] = {}

            if CROSSINGS_PATH.exists():
                with open(CROSSINGS_PATH, "r", encoding="utf-8") as f:
                    raw_crossings = json.load(f)
                    for c in raw_crossings:
                        city = (c.get("city") or "").strip()
                        lat = c.get("latitude")
                        lon = c.get("longitude")
                        if lat is None or lon is None:
                            continue

                        self.crossings.append({
                            "id": c.get("id"),
                            "local_name": c.get("localName"),
                            "short_name": short_phatak_name(c.get("localName"), c.get("officialLcNo"), city),
                            "official_lc_no": c.get("officialLcNo"),
                            "city": city,
                            "district": c.get("district"),
                            "latitude": float(lat),
                            "longitude": float(lon),
                            "status": c.get("status", "Manned"),
                            "railway_section": c.get("railwaySection", ""),
                        })

                        if city:
                            city_coords.setdefault(city, []).append((float(lat), float(lon)))

                        st = c.get("station") or {}
                        st_code = (st.get("stationCode") or "").strip().upper()
                        if st_code and st.get("latitude") is not None and st.get("longitude") is not None:
                            if st_code not in station_map:
                                station_map[st_code] = {
                                    "code": st_code,
                                    "name": st.get("stationName") or f"{city} Railway Station",
                                    "city": (st.get("city") or city).strip(),
                                    "district": (st.get("district") or c.get("district") or "").strip(),
                                    "latitude": float(st["latitude"]),
                                    "longitude": float(st["longitude"]),
                                    "platforms": int(st.get("platforms") or 2),
                                    "railway_line": st.get("railwayLine") or "Northern Railway Broad Gauge",
                                    "division": st.get("division") or "Firozpur / Ambala (NR)",
                                }
                            st_city = station_map[st_code]["city"]
                            if st_city:
                                city_coords.setdefault(st_city, []).append(
                                    (station_map[st_code]["latitude"], station_map[st_code]["longitude"])
                                )

            self.stations = list(station_map.values())

            for city, pts in city_coords.items():
                avg_lat = sum(p[0] for p in pts) / len(pts)
                avg_lon = sum(p[1] for p in pts) / len(pts)
                self.city_centers[city] = (round(avg_lat, 5), round(avg_lon, 5))

            # Order cities: featured Punjab rail centers first, then alphabetical
            featured_present = [c for c in FEATURED_CITIES if c in self.city_centers]
            remaining = sorted([c for c in self.city_centers.keys() if c not in featured_present])
            self.available_cities = featured_present + remaining
            self.loaded = True
            logger.info(
                f"RailwayTopologyStore loaded: {len(self.tracks)} tracks, "
                f"{len(self.stations)} stations, {len(self.crossings)} crossings across {len(self.available_cities)} cities."
            )
        except Exception as e:
            logger.error(f"Failed to load railway topology data: {e}")

    def resolve_city_center(self, city: str) -> Tuple[str, float, float]:
        norm = city.strip()
        for existing in self.city_centers:
            if existing.lower() == norm.lower():
                lat, lon = self.city_centers[existing]
                return existing, lat, lon
        # Partial match
        for existing in self.city_centers:
            if norm.lower() in existing.lower():
                lat, lon = self.city_centers[existing]
                return existing, lat, lon
        # Fallback to Ludhiana
        if "Ludhiana" in self.city_centers:
            lat, lon = self.city_centers["Ludhiana"]
            return "Ludhiana", lat, lon
        return "Ludhiana", 30.91225, 75.84938

    def get_city_topology(self, city: str, radius_km: float = 18.0) -> Dict[str, Any]:
        resolved_city, c_lat, c_lon = self.resolve_city_center(city)

        # Primary city stations + nearby corridor stations (for train corridor metadata)
        nearby_stations = []
        for st in self.stations:
            dist = haversine_km(c_lat, c_lon, st["latitude"], st["longitude"])
            is_primary = st["city"].lower() == resolved_city.lower()
            if is_primary or dist <= radius_km:
                st_copy = dict(st)
                st_copy["distance_km"] = round(dist, 2)
                st_copy["is_primary_city"] = is_primary
                nearby_stations.append(st_copy)

        nearby_stations.sort(key=lambda s: (0 if s["is_primary_city"] else 1, s["distance_km"]))

        # Strictly collect ALL level crossings belonging to the selected city (fallback to <= 10km only if 0 matched)
        exact_city_crossings = []
        for cr in self.crossings:
            if (cr["city"] or "").lower() == resolved_city.lower():
                cr_copy = dict(cr)
                cr_copy["distance_km"] = round(haversine_km(c_lat, c_lon, cr["latitude"], cr["longitude"]), 2)
                cr_copy["is_primary_city"] = True
                exact_city_crossings.append(cr_copy)

        if not exact_city_crossings:
            for cr in self.crossings:
                dist = haversine_km(c_lat, c_lon, cr["latitude"], cr["longitude"])
                if dist <= 10.0:
                    cr_copy = dict(cr)
                    cr_copy["distance_km"] = round(dist, 2)
                    cr_copy["is_primary_city"] = True
                    exact_city_crossings.append(cr_copy)

        exact_city_crossings.sort(key=lambda x: x["distance_km"])

        # Recompute tight city center from the city's crossings when available so camera locks cleanly onto the city
        if exact_city_crossings:
            c_lat = round(sum(c["latitude"] for c in exact_city_crossings) / len(exact_city_crossings), 5)
            c_lon = round(sum(c["longitude"] for c in exact_city_crossings) / len(exact_city_crossings), 5)

        # Focused city railway tracks (~0.14 deg ~= 15 km corridor around city)
        lat_pad = 0.14
        lon_pad = 0.16
        city_tracks = []
        for t in self.tracks:
            if (
                t["max_lat"] >= c_lat - lat_pad
                and t["min_lat"] <= c_lat + lat_pad
                and t["max_lon"] >= c_lon - lon_pad
                and t["min_lon"] <= c_lon + lon_pad
            ):
                city_tracks.append({
                    "id": t["id"],
                    "name": t["name"],
                    "coords": t["coords"],
                })

        return {
            "city": resolved_city,
            "center": {"latitude": c_lat, "longitude": c_lon},
            "stations": nearby_stations[:35],
            "crossings": exact_city_crossings,
            "tracks": city_tracks[:180],
            "track_geometry_available": len(city_tracks) > 0,
            "total_tracks": len(self.tracks),
        }

    def query_tracks(
        self,
        min_lat: Optional[float] = None,
        min_lng: Optional[float] = None,
        max_lat: Optional[float] = None,
        max_lng: Optional[float] = None,
        center_lat: Optional[float] = None,
        center_lng: Optional[float] = None,
        radius_km: float = 15.0,
        expand_km: float = 0.0,
        zoom: float = 12.0,
    ) -> Dict[str, Any]:
        """Filters preloaded railway tracks in-memory with optional expansion & zoom-based LOD."""
        if zoom < 7.5:
            coord_key = "coords_low"
            lod = "low"
        elif zoom < 9.0:
            coord_key = "coords_med"
            lod = "medium"
        else:
            coord_key = "coords"
            lod = "full"

        # Expand query window by km margin if requested (~111 km/deg lat, ~95 km/deg lon at 31N)
        pad_lat = max(0.0, expand_km) / 111.0
        pad_lon = max(0.0, expand_km) / 95.0

        use_bbox = (
            min_lat is not None
            and min_lng is not None
            and max_lat is not None
            and max_lng is not None
        )

        if use_bbox:
            q_min_lat = min(min_lat, max_lat) - pad_lat
            q_max_lat = max(min_lat, max_lat) + pad_lat
            q_min_lon = min(min_lng, max_lng) - pad_lon
            q_max_lon = max(min_lng, max_lng) + pad_lon
        elif center_lat is not None and center_lng is not None:
            r_lat = max(1.0, radius_km) / 111.0 + pad_lat
            r_lon = max(1.0, radius_km) / 95.0 + pad_lon
            q_min_lat = center_lat - r_lat
            q_max_lat = center_lat + r_lat
            q_min_lon = center_lng - r_lon
            q_max_lon = center_lng + r_lon
        else:
            q_min_lat, q_max_lat = 29.0, 33.0
            q_min_lon, q_max_lon = 73.5, 77.5

        matched = [
            {
                "id": t["id"],
                "name": t["name"],
                "coords": t[coord_key],
            }
            for t in self.tracks
            if (
                t["max_lat"] >= q_min_lat
                and t["min_lat"] <= q_max_lat
                and t["max_lon"] >= q_min_lon
                and t["min_lon"] <= q_max_lon
            )
        ]

        return {
            "status": "ok",
            "lod": lod,
            "zoom": zoom,
            "count": len(matched),
            "total_tracks": len(self.tracks),
            "bounds": {
                "min_lat": round(q_min_lat, 5),
                "min_lng": round(q_min_lon, 5),
                "max_lat": round(q_max_lat, 5),
                "max_lng": round(q_max_lon, 5),
            },
            "tracks": matched,
        }


topology_store = RailwayTopologyStore()


# ============================================================================
# Auth Helper
# ============================================================================

def verify_admin_token(authorization: Optional[str], token_query: Optional[str] = None) -> Dict[str, Any]:
    raw_token = None
    if authorization and authorization.startswith("Bearer "):
        raw_token = authorization.split(" ", 1)[1].strip()
    elif token_query:
        raw_token = token_query.strip()

    if not raw_token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Missing admin authorization token.")

    payload = decode_access_token(raw_token)
    if not payload or payload.get("role") != "admin":
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid or expired admin session.")
    return payload


# ============================================================================
# Landmarks Provider (TomTom Search Nearby API + Curated Local Landmarks)
# ============================================================================

def _build_fallback_landmarks(city: str, c_lat: float, c_lon: float, stations: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Provides realistic local civic landmarks near the city center & main station."""
    primary_st = stations[0] if stations else {"latitude": c_lat, "longitude": c_lon, "name": f"{city} Junction"}
    s_lat = primary_st["latitude"]
    s_lon = primary_st["longitude"]
    return [
        {
            "id": f"lm-{city}-bus",
            "name": f"{city} Inter-State Bus Stand",
            "category": "Transit Hub",
            "icon": "🚌",
            "latitude": round(s_lat - 0.0085, 5),
            "longitude": round(s_lon + 0.0095, 5),
            "source": "Curated Local Landmark",
        },
        {
            "id": f"lm-{city}-hosp",
            "name": f"Civil Hospital {city}",
            "category": "Hospital",
            "icon": "🏥",
            "latitude": round(s_lat + 0.0102, 5),
            "longitude": round(s_lon - 0.0078, 5),
            "source": "Curated Local Landmark",
        },
        {
            "id": f"lm-{city}-mkt",
            "name": f"{city} Clock Tower / Main Chowk",
            "category": "Major Landmark",
            "icon": "🏛️",
            "latitude": round(s_lat + 0.0042, 5),
            "longitude": round(s_lon + 0.0061, 5),
            "source": "Curated Local Landmark",
        },
        {
            "id": f"lm-{city}-rob",
            "name": f"{city} Railway Overbridge / GT Road",
            "category": "Road Corridor",
            "icon": "🌉",
            "latitude": round(s_lat - 0.0048, 5),
            "longitude": round(s_lon - 0.0092, 5),
            "source": "Curated Local Landmark",
        },
    ]


async def fetch_city_landmarks(city: str, c_lat: float, c_lon: float, stations: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    now = time.time()
    cache_key = city.lower()
    if cache_key in _landmark_cache:
        ts, cached_list = _landmark_cache[cache_key]
        if now - ts < _LANDMARK_CACHE_TTL_SEC:
            return cached_list

    landmarks = _build_fallback_landmarks(city, c_lat, c_lon, stations)

    if TOMTOM_API_KEY and _tomtom_runtime_status.get("status") != "invalid_key":
        try:
            params = {
                "key": TOMTOM_API_KEY,
                "lat": c_lat,
                "lon": c_lon,
                "radius": 6000,
                "limit": 12,
                "categorySet": "7321,7315,7332,9942",  # Hospitals, Civic centers, Markets, Public transit
            }
            async with httpx.AsyncClient(timeout=6.0) as client:
                resp = await client.get(TOMTOM_NEARBY_BASE, params=params)
                if resp.status_code == 200:
                    results = resp.json().get("results", [])
                    tomtom_items = []
                    for idx, r in enumerate(results):
                        poi = r.get("poi") or {}
                        pos = r.get("position") or {}
                        if pos.get("lat") is None or pos.get("lon") is None:
                            continue
                        cat_list = poi.get("categories") or ["Landmark"]
                        cat = cat_list[0].title()
                        icon = "🏥" if "hospital" in cat.lower() else ("🚌" if "transit" in cat.lower() or "bus" in cat.lower() else "📍")
                        tomtom_items.append({
                            "id": f"tt-{r.get('id', idx)}",
                            "name": poi.get("name") or "City Landmark",
                            "category": cat,
                            "icon": icon,
                            "latitude": float(pos["lat"]),
                            "longitude": float(pos["lon"]),
                            "source": "TomTom Search POI",
                        })
                    if tomtom_items:
                        landmarks = tomtom_items + landmarks[:2]
                elif resp.status_code in (401, 403):
                    _tomtom_runtime_status["status"] = "invalid_key"
                    _tomtom_runtime_status["message"] = "Invalid or expired TomTom API key (HTTP 401/403)."
        except Exception as e:
            logger.debug(f"TomTom POI fetch fallback for {city}: {e}")

    _landmark_cache[cache_key] = (now, landmarks)
    return landmarks


# ============================================================================
# Crowd Level Provider (Configurable API or Realistic Station/Area Sensor Mock)
# ============================================================================

async def fetch_city_crowd_levels(
    city: str,
    stations: List[Dict[str, Any]],
    simulate_unavailable: bool = False,
) -> Tuple[List[Dict[str, Any]], str]:
    """
    Returns crowd indicator per station:
      - green: Low crowd (< 40%)
      - yellow: Medium crowd (40% - 70%)
      - red: High crowd (> 70%)
      - gray: Crowd data unavailable
    """
    now_iso = datetime.now(timezone.utc).isoformat()

    if simulate_unavailable:
        return [
            {
                "station_code": st["code"],
                "station_name": st["name"],
                "latitude": st["latitude"],
                "longitude": st["longitude"],
                "level": "unavailable",
                "color": "gray",
                "color_hex": "#94A3B8",
                "label": "Crowd data unavailable",
                "score_percent": None,
                "crowd_count_estimate": None,
                "platform_density": "Sensor offline",
                "nearby_road_congestion": "Unknown",
                "updated_at": now_iso,
                "source": "Fallback (Sensor Unavailable)",
            }
            for st in stations[:20]
        ], "unavailable"

    if CROWD_API_URL:
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                resp = await client.get(CROWD_API_URL, params={"city": city})
                if resp.status_code == 200:
                    payload = resp.json()
                    if isinstance(payload, list):
                        return payload, "live_api"
        except Exception as e:
            logger.warning(f"External CROWD_API_URL error, falling back to simulator: {e}")

    # Deterministic time-evolving crowd profile per station (only marked unavailable on actual feed failure)
    t_bucket = int(time.time() / 30)
    crowd_items: List[Dict[str, Any]] = []

    for idx, st in enumerate(stations[:25]):
        # Major hub stays active with rush/traffic so red traffic annotation pins remain testable alongside low/medium halts
        if idx == 0:
            score = int(max(72, min(94, round(82 + 9 * math.sin(t_bucket * 0.6)))))
        else:
            base = 52 if st.get("platforms", 2) >= 3 or st.get("is_primary_city") else 30
            wave = 26 * math.sin((t_bucket + idx * 1.9) * 0.45)
            score = int(max(10, min(96, round(base + wave))))

        if score < 40:
            level, color, color_hex, label = "low", "green", "#10B981", "Low Crowd"
            density, road = "Light footfall on platforms", "Smooth approach road"
        elif score <= 70:
            level, color, color_hex, label = "medium", "yellow", "#F59E0B", "Medium Crowd"
            density, road = "Moderate passenger boarding", "Steady traffic at station gate"
        else:
            level, color, color_hex, label = "high", "red", "#EF4444", "High Crowd"
            density, road = "Heavy platform & concourse rush", "Congested entry/exit road"

        est_count = int(score * (14 if st.get("is_primary_city") else 5))

        crowd_items.append({
            "station_code": st["code"],
            "station_name": st["name"],
            "latitude": st["latitude"],
            "longitude": st["longitude"],
            "level": level,
            "color": color,
            "color_hex": color_hex,
            "label": label,
            "score_percent": score,
            "crowd_count_estimate": est_count,
            "platform_density": density,
            "nearby_road_congestion": road,
            "updated_at": now_iso,
            "source": "Simulated Station Sensor Feed",
        })

    return crowd_items, "simulated"


# ============================================================================
# Live Train GPS Generator Along Real OSM Track Geometry
# ============================================================================

def _stitch_corridor_from_seed(seed: Dict[str, Any], pool: List[Dict[str, Any]], max_km: float = 45.0) -> List[List[float]]:
    """Stitches connected OSM track fragments at endpoints so train paths extend continuously."""
    coords = list(seed.get("coords") or [])
    if len(coords) < 2 or not pool:
        return coords

    used = {str(seed.get("id", ""))}

    def total_km(pts: List[List[float]]) -> float:
        return sum(haversine_km(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) for i in range(len(pts) - 1))

    # Extend both ends greedily along touching track fragments (<= 0.18 km junction gap)
    for _ in range(18):
        if total_km(coords) >= max_km:
            break
        extended = False
        head = coords[0]
        tail = coords[-1]
        for cand in pool:
            cid = str(cand.get("id", ""))
            if not cid or cid in used:
                continue
            cpts = cand.get("coords") or []
            if len(cpts) < 2:
                continue
            if haversine_km(tail[0], tail[1], cpts[0][0], cpts[0][1]) <= 0.18:
                coords.extend(cpts[1:])
                used.add(cid)
                extended = True
                break
            if haversine_km(tail[0], tail[1], cpts[-1][0], cpts[-1][1]) <= 0.18:
                coords.extend(list(reversed(cpts))[1:])
                used.add(cid)
                extended = True
                break
            if haversine_km(head[0], head[1], cpts[-1][0], cpts[-1][1]) <= 0.18:
                coords = list(cpts[:-1]) + coords
                used.add(cid)
                extended = True
                break
            if haversine_km(head[0], head[1], cpts[0][0], cpts[0][1]) <= 0.18:
                coords = list(reversed(cpts))[:-1] + coords
                used.add(cid)
                extended = True
                break
        if not extended:
            break
    return coords


def _select_active_corridors(tracks: List[Dict[str, Any]], stations: List[Dict[str, Any]], count: int = 3) -> List[Dict[str, Any]]:
    """Selects continuous OSM railway tracks near the selected city for active live trains."""
    if not tracks:
        return []

    # Sort tracks by vertex count & span so trains run along substantial visible railway lines
    def track_score(t: Dict[str, Any]) -> float:
        coords = t["coords"]
        total_km = 0.0
        for i in range(len(coords) - 1):
            total_km += haversine_km(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1])
        return total_km

    ranked = sorted(tracks, key=track_score, reverse=True)
    selected = []
    for t in ranked:
        if len(t["coords"]) >= 2 and track_score(t) >= 0.8:
            selected.append(t)
        if len(selected) >= count:
            break

    if not selected:
        selected = ranked[:count]

    corridors = []
    stitch_pool = topology_store.tracks if topology_store.loaded and topology_store.tracks else tracks
    for idx, t in enumerate(selected):
        coords = _stitch_corridor_from_seed(t, stitch_pool, max_km=42.0)
        # Find ordered stations nearest to this track corridor
        corridor_stations = []
        for st in stations:
            min_d = min(haversine_km(st["latitude"], st["longitude"], c[0], c[1]) for c in coords)
            if min_d <= 8.0:
                corridor_stations.append(st)

        # Fallback to closest 2 stations if track passes slightly away from station markers
        if len(corridor_stations) < 2 and stations:
            mid = coords[len(coords) // 2]
            by_dist = sorted(stations, key=lambda s: haversine_km(s["latitude"], s["longitude"], mid[0], mid[1]))
            corridor_stations = by_dist[:3]

        corridors.append({
            "track": t,
            "coords": coords,
            "stations": corridor_stations,
        })
    return corridors


def _interpolate_along_polyline(coords: List[List[float]], progress_0_to_1: float) -> Tuple[float, float, float]:
    """Interpolates (lat, lon, heading_deg) along a polyline for progress in [0, 1]."""
    if len(coords) < 2:
        return coords[0][0], coords[0][1], 0.0

    seg_lengths = []
    total = 0.0
    for i in range(len(coords) - 1):
        d = haversine_km(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1])
        seg_lengths.append(d)
        total += d

    if total <= 1e-6:
        return coords[0][0], coords[0][1], 0.0

    target = max(0.0, min(1.0, progress_0_to_1)) * total
    acc = 0.0
    for i, seg_len in enumerate(seg_lengths):
        if acc + seg_len >= target or i == len(seg_lengths) - 1:
            local_t = (target - acc) / max(seg_len, 1e-6)
            local_t = max(0.0, min(1.0, local_t))
            a, b = coords[i], coords[i + 1]
            lat = a[0] + local_t * (b[0] - a[0])
            lon = a[1] + local_t * (b[1] - a[1])
            hdg = bearing_deg(a[0], a[1], b[0], b[1])
            return lat, lon, hdg
        acc += seg_len

    return coords[-1][0], coords[-1][1], 0.0


async def fetch_city_live_trains(
    city: str,
    topology: Dict[str, Any],
    simulate_gps_delay: bool = False,
    simulate_train_offline: bool = False,
) -> Tuple[List[Dict[str, Any]], str]:
    """
    Fetches live train GPS feeds (from external LIVE_TRAIN_API_URL if configured,
    or realistic noisy GPS telemetry along actual OSM tracks for Kalman validation).
    """
    if simulate_train_offline:
        return [], "unavailable"

    if LIVE_TRAIN_API_URL:
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                resp = await client.get(LIVE_TRAIN_API_URL, params={"city": city})
                if resp.status_code == 200:
                    data = resp.json()
                    if isinstance(data, list) and data:
                        return data, "live_api"
        except Exception as e:
            logger.warning(f"External LIVE_TRAIN_API_URL unavailable, falling back to track simulator: {e}")

    tracks = topology.get("tracks") or []
    stations = topology.get("stations") or []
    corridors = _select_active_corridors(tracks, stations, count=3)
    if not corridors:
        return [], "no_tracks"

    now_sec = time.time()
    now_iso = datetime.now(timezone.utc).isoformat()
    trains: List[Dict[str, Any]] = []

    for idx, corr in enumerate(corridors):
        meta = PUNJAB_CORRIDOR_TRAINS[idx % len(PUNJAB_CORRIDOR_TRAINS)]
        coords = corr["coords"]
        # Continuous back-and-forth progress along the track corridor
        cycle_seconds = 180.0 + idx * 45.0
        phase = ((now_sec + idx * 53.0) % (cycle_seconds * 2)) / cycle_seconds
        forward = phase <= 1.0
        progress = phase if forward else (2.0 - phase)

        ordered_coords = coords if forward else list(reversed(coords))
        true_lat, true_lon, true_hdg = _interpolate_along_polyline(ordered_coords, progress if forward else (1.0 - progress))

        # Inject realistic GPS noise (~15m to ~45m jitter) so Kalman Filter actively smooths the raw GPS!
        noise_freq = now_sec * (0.9 + idx * 0.25)
        jitter_m = 18.0 + 16.0 * abs(math.sin(noise_freq * 0.7))
        # Periodic spike on train #2 every ~35s to visibly demonstrate Kalman outlier down-weighting/rejection!
        is_low_acc_burst = (idx == 1 and int(now_sec) % 35 in (0, 1, 2))
        if is_low_acc_burst:
            jitter_m = 95.0
            gps_acc = 115.0
        else:
            gps_acc = round(10.0 + 18.0 * abs(math.cos(noise_freq * 0.5)), 1)

        lat_noise = (jitter_m * math.sin(noise_freq * 1.7)) / 111139.0
        lon_noise = (jitter_m * math.cos(noise_freq * 1.3)) / (111139.0 * max(0.2, math.cos(math.radians(true_lat))))

        speed_variation = 6.0 * math.sin(now_sec * 0.15 + idx)
        speed_kmh = round(max(24.0, meta["base_speed_kmh"] + speed_variation), 1)

        route_st = corr["stations"] if forward else list(reversed(corr["stations"]))
        route_station_objs = [
            {
                "code": s["code"],
                "name": s["name"],
                "latitude": s["latitude"],
                "longitude": s["longitude"],
            }
            for s in route_st
        ]

        curr_st_label = f"{route_st[0]['name']} ({route_st[0]['code']})" if route_st else f"{city} Approach"
        next_st_label = f"{route_st[-1]['name']} ({route_st[-1]['code']})" if len(route_st) > 1 else curr_st_label

        is_delayed_sample = simulate_gps_delay and idx == 0

        trains.append({
            "train_number": meta["train_number"],
            "train_name": meta["train_name"],
            "train_type": meta["train_type"],
            "raw_latitude": None if is_delayed_sample else round(true_lat + lat_noise, 6),
            "raw_longitude": None if is_delayed_sample else round(true_lon + lon_noise, 6),
            "gps_accuracy_meters": gps_acc,
            "raw_speed_kmh": speed_kmh,
            "heading_deg": round(true_hdg, 1),
            "current_station": curr_st_label,
            "next_station": next_st_label,
            "route_name": corr["track"]["name"],
            "route_status": meta["route_status"],
            "route_stations": route_station_objs,
            "route_coordinates": ordered_coords,
            "gps_delayed": is_delayed_sample,
            "timestamp": now_iso,
            "source": "Simulated Track GPS (Kalman Validation)",
        })

    return trains, "simulated"


_crossing_state_cache: Dict[str, Dict[str, Any]] = {}


def evaluate_city_crossings_telemetry(
    crossings: List[Dict[str, Any]],
    trains: List[Dict[str, Any]],
    simulate_unavailable: bool = False,
) -> List[Dict[str, Any]]:
    """
    Computes smooth, hysteresis-stabilized gate status (OPEN / CLOSING_SOON / CLOSED / UNAVAILABLE),
    road traffic intensity, and estimated waiting people count for every Phatak in the city.

    UNAVAILABLE is reserved strictly as a last-resort fallback when live train telemetry
    is missing/offline or unavailability is explicitly simulated.
    """
    now_ts = time.time()
    now_iso = datetime.now(timezone.utc).isoformat()
    t_bucket = int(now_ts / 20)
    results: List[Dict[str, Any]] = []

    valid_trains = [
        tr for tr in (trains or [])
        if tr.get("raw_latitude") is not None and tr.get("raw_longitude") is not None
    ]
    no_live_trains = simulate_unavailable or len(valid_trains) == 0

    for idx, cr in enumerate(crossings):
        cr_id = str(cr["id"])
        c_lat = cr["latitude"]
        c_lon = cr["longitude"]

        if no_live_trains:
            _crossing_state_cache.pop(cr_id, None)
            results.append({
                "crossing_id": cr["id"],
                "short_name": cr.get("short_name") or cr.get("official_lc_no") or "Phatak",
                "latitude": c_lat,
                "longitude": c_lon,
                "status_key": "UNAVAILABLE",
                "status_label": "Unavailable",
                "color_hex": "#94A3B8",
                "traffic_level": "unavailable",
                "traffic_label": "Unavailable",
                "people_count": None,
                "dot_count": 0,
                "nearest_train": None,
                "eta_minutes": None,
                "updated_at": now_iso,
            })
            continue

        nearest_dist_km = 999.0
        nearest_train_label = None
        nearest_eta_min = None
        nearest_is_approaching = False

        for tr in valid_trains:
            t_lat = float(tr["raw_latitude"])
            t_lon = float(tr["raw_longitude"])
            d_km = haversine_km(c_lat, c_lon, t_lat, t_lon)
            if d_km < nearest_dist_km:
                nearest_dist_km = d_km
                spd = max(30.0, float(tr.get("raw_speed_kmh") or 60.0))
                hdg_rad = math.radians(float(tr.get("heading_deg") or 0.0))
                step_km = (spd / 3600.0) * 8.0
                fut_lat = t_lat + (step_km / 111.139) * math.cos(hdg_rad)
                fut_lon = t_lon + (step_km / (111.139 * max(0.2, math.cos(math.radians(t_lat))))) * math.sin(hdg_rad)
                fut_dist_km = haversine_km(c_lat, c_lon, fut_lat, fut_lon)
                nearest_is_approaching = fut_dist_km <= d_km + 0.02
                nearest_eta_min = max(1, int(round((d_km / spd) * 60.0)))
                nearest_train_label = f"#{tr.get('train_number')} {tr.get('train_name', '')}".strip()

        # Exponential smoothing + hysteresis prevents Red <-> Orange flickering near boundaries
        prev = _crossing_state_cache.get(cr_id)
        if prev is not None and (now_ts - prev["ts"]) < 30.0:
            smooth_dist_km = 0.55 * nearest_dist_km + 0.45 * prev["dist_km"]
            prev_status = prev["status_key"]
            since_change = now_ts - prev["changed_at"]
        else:
            smooth_dist_km = nearest_dist_km
            prev_status = None
            since_change = 999.0

        # Asymmetric thresholds + minimum hold prevent puzzle oscillation between RED and ORANGE
        if smooth_dist_km <= 0.95 or (prev_status == "CLOSED" and (smooth_dist_km <= 1.25 or since_change < 8.0)):
            status_key, status_label, color_hex = "CLOSED", "Closed", "#EF4444"
            wave = int(12 * abs(math.sin((t_bucket + idx) * 0.7)))
            people_count = 42 + wave
            traffic_level, traffic_label, dot_count = "high", "Heavy Traffic", 6
        elif (
            (nearest_is_approaching and smooth_dist_km <= 2.75)
            or (prev_status == "CLOSING_SOON" and nearest_is_approaching and smooth_dist_km <= 3.15)
            or (prev_status == "CLOSING_SOON" and since_change < 6.0 and smooth_dist_km <= 3.15)
        ):
            status_key, status_label, color_hex = "CLOSING_SOON", "Close in Soon", "#F59E0B"
            wave = int(8 * abs(math.sin((t_bucket + idx) * 0.6)))
            people_count = 20 + wave
            traffic_level, traffic_label, dot_count = "medium", "Moderate Traffic", 4
        else:
            status_key, status_label, color_hex = "OPEN", "Open", "#10B981"
            wave = int(8 * abs(math.sin((t_bucket + idx * 1.3) * 0.5)))
            people_count = 5 + wave
            if people_count >= 12:
                traffic_level, traffic_label, dot_count = "medium", "Moderate Traffic", 3
            else:
                traffic_level, traffic_label, dot_count = "low", "Low Traffic", 2

        changed_at = now_ts if (prev_status != status_key) else (prev["changed_at"] if prev else now_ts)
        _crossing_state_cache[cr_id] = {
            "status_key": status_key,
            "dist_km": smooth_dist_km,
            "ts": now_ts,
            "changed_at": changed_at,
        }

        results.append({
            "crossing_id": cr["id"],
            "short_name": cr.get("short_name") or cr.get("official_lc_no") or "Phatak",
            "latitude": c_lat,
            "longitude": c_lon,
            "status_key": status_key,
            "status_label": status_label,
            "color_hex": color_hex,
            "traffic_level": traffic_level,
            "traffic_label": traffic_label,
            "people_count": people_count,
            "dot_count": dot_count,
            "nearest_train": nearest_train_label,
            "eta_minutes": nearest_eta_min,
            "distance_km": round(nearest_dist_km, 2) if nearest_dist_km < 900 else None,
            "updated_at": now_iso,
        })

    return results


# ============================================================================
# REST Endpoints
# ============================================================================

@router.get("/config", summary="Get TomTom, Mapbox & Google Maps Configuration + Kalman Parameters")
async def get_map_config(authorization: Optional[str] = Header(None)):
    verify_admin_token(authorization)
    mb_token = os.environ.get("MAPBOX_ACCESS_TOKEN", MAPBOX_ACCESS_TOKEN).strip()
    gmaps_key = os.environ.get("GOOGLE_MAPS_API_KEY", GOOGLE_MAPS_API_KEY).strip()
    default_style = "mapbox-light" if mb_token else ("google" if gmaps_key else "positron")
    return {
        "status": "ok",
        "tomtom_configured": bool(TOMTOM_API_KEY),
        "tomtom_status": _tomtom_runtime_status["status"],
        "tomtom_message": _tomtom_runtime_status["message"],
        "mapbox_configured": bool(mb_token),
        "mapbox_access_token": mb_token if mb_token else None,
        "mapbox_tile_url_template": "/apis/admin/map/mapbox-tiles/{style}/{z}/{x}/{y}.png",
        "google_maps_configured": bool(gmaps_key),
        "google_maps_api_key": gmaps_key if gmaps_key else None,
        "default_style": default_style,
        "tile_url_template": "/apis/admin/map/tiles/{style}/{z}/{x}/{y}.png",
        "traffic_tile_url_template": "/apis/admin/map/traffic-tiles/{z}/{x}/{y}.png",
        "available_cities": topology_store.available_cities,
        "default_city": "Dhariwal",
        "poll_interval_seconds": TRAIN_POLL_INTERVAL_SECONDS,
        "kalman_config": {
            "state_model": ["latitude", "longitude", "velocityLatitude", "velocityLongitude"],
            "processNoisePosVarPerSec": 1.5e-11,
            "processNoiseVelVarPerSec": 2.5e-10,
            "poorAccuracyThresholdMeters": 75,
            "maxRealisticSpeedKmh": 165,
            "trackUncertainThresholdMeters": 250,
            "maxPredictionHoldSeconds": 45,
        },
        "dataset_summary": {
            "tracks": len(topology_store.tracks),
            "stations": len(topology_store.stations),
            "crossings": len(topology_store.crossings),
            "cities": len(topology_store.available_cities),
        },
    }


@router.get("/tomtom-health", summary="Verify Server-Side TomTom API Key")
async def check_tomtom_health(authorization: Optional[str] = Header(None)):
    verify_admin_token(authorization)
    if not TOMTOM_API_KEY:
        _tomtom_runtime_status.update({
            "status": "missing_key",
            "message": "TOMTOM_API_KEY environment variable is not configured.",
            "last_checked": datetime.now(timezone.utc).isoformat(),
        })
        return _tomtom_runtime_status

    test_url = f"{TOMTOM_TILE_BASE}/night/10/728/420.png"
    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            resp = await client.get(test_url, params={"key": TOMTOM_API_KEY, "tileSize": 256})
            if resp.status_code == 200:
                _tomtom_runtime_status.update({
                    "status": "ok",
                    "message": "TomTom Maps API connected and serving tiles.",
                    "last_checked": datetime.now(timezone.utc).isoformat(),
                })
            elif resp.status_code in (401, 403):
                _tomtom_runtime_status.update({
                    "status": "invalid_key",
                    "message": "Invalid or expired TomTom API key (HTTP 401/403).",
                    "last_checked": datetime.now(timezone.utc).isoformat(),
                })
            else:
                _tomtom_runtime_status.update({
                    "status": "error",
                    "message": f"TomTom Map API returned HTTP {resp.status_code}.",
                    "last_checked": datetime.now(timezone.utc).isoformat(),
                })
    except Exception as e:
        _tomtom_runtime_status.update({
            "status": "error",
            "message": f"TomTom Map service unreachable: {e}",
            "last_checked": datetime.now(timezone.utc).isoformat(),
        })
    return _tomtom_runtime_status


@router.get("/google-health", summary="Verify Server-Side Google Maps API Key")
async def check_google_maps_health(authorization: Optional[str] = Header(None)):
    verify_admin_token(authorization)
    gmaps_key = os.environ.get("GOOGLE_MAPS_API_KEY", GOOGLE_MAPS_API_KEY).strip()
    if not gmaps_key:
        return {
            "status": "missing_key",
            "message": "GOOGLE_MAPS_API_KEY environment variable is not configured in Phatak Env.",
            "last_checked": datetime.now(timezone.utc).isoformat(),
        }

    test_url = "https://maps.googleapis.com/maps/api/staticmap"
    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            resp = await client.get(
                test_url,
                params={"center": "30.91225,75.84938", "zoom": 12, "size": "120x120", "key": gmaps_key},
            )
            if resp.status_code == 200:
                return {
                    "status": "ok",
                    "message": "Google Maps Platform API connected and active.",
                    "last_checked": datetime.now(timezone.utc).isoformat(),
                }
            return {
                "status": "not_activated",
                "http_status": resp.status_code,
                "message": f"Google Maps rejected key (HTTP {resp.status_code}). Enable Maps JavaScript API & billing in Google Cloud Console.",
                "last_checked": datetime.now(timezone.utc).isoformat(),
            }
    except Exception as e:
        return {
            "status": "error",
            "message": f"Google Maps check failed: {e}",
            "last_checked": datetime.now(timezone.utc).isoformat(),
        }


def _cache_get_tile(cache_key: str, ttl_sec: int) -> Optional[bytes]:
    """Return cached raster tile bytes when fresh, promoting LRU entry."""
    if cache_key not in _tile_cache:
        return None
    ts, img_bytes = _tile_cache[cache_key]
    if time.time() - ts >= ttl_sec:
        return None
    _tile_cache.move_to_end(cache_key)
    return img_bytes


def _cache_put_tile(cache_key: str, img_bytes: bytes) -> None:
    """Store raster tile bytes in bounded LRU cache."""
    _tile_cache[cache_key] = (time.time(), img_bytes)
    while len(_tile_cache) > _TILE_CACHE_MAX:
        _tile_cache.popitem(last=False)


@router.get("/mapbox-health", summary="Verify Server-Side Mapbox Access Token")
async def check_mapbox_health(authorization: Optional[str] = Header(None)):
    verify_admin_token(authorization)
    mb_token = os.environ.get("MAPBOX_ACCESS_TOKEN", MAPBOX_ACCESS_TOKEN).strip()
    if not mb_token:
        return {
            "status": "missing_key",
            "message": "MAPBOX_ACCESS_TOKEN environment variable is not configured in Phatak Env.",
            "last_checked": datetime.now(timezone.utc).isoformat(),
        }

    test_url = f"{MAPBOX_STYLES_TILE_BASE}/streets-v12/tiles/256/10/728/420"
    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            resp = await client.get(test_url, params={"access_token": mb_token})
            if resp.status_code == 200:
                return {
                    "status": "ok",
                    "message": "Mapbox Styles API connected and serving tiles.",
                    "last_checked": datetime.now(timezone.utc).isoformat(),
                }
            if resp.status_code in (401, 403):
                return {
                    "status": "invalid_key",
                    "http_status": resp.status_code,
                    "message": f"Invalid or restricted Mapbox access token (HTTP {resp.status_code}).",
                    "last_checked": datetime.now(timezone.utc).isoformat(),
                }
            return {
                "status": "error",
                "http_status": resp.status_code,
                "message": f"Mapbox tile server returned HTTP {resp.status_code}.",
                "last_checked": datetime.now(timezone.utc).isoformat(),
            }
    except Exception as e:
        return {
            "status": "error",
            "message": f"Mapbox service unreachable: {e}",
            "last_checked": datetime.now(timezone.utc).isoformat(),
        }


@router.get("/mapbox-tiles/{style}/{z}/{x}/{y}.png", summary="Authenticated Mapbox Raster Tile Proxy")
async def proxy_mapbox_tile(
    style: str,
    z: int,
    x: int,
    y: int,
    authorization: Optional[str] = Header(None),
    token: Optional[str] = Query(None),
):
    verify_admin_token(authorization, token_query=token)

    mb_token = os.environ.get("MAPBOX_ACCESS_TOKEN", MAPBOX_ACCESS_TOKEN).strip()
    if not mb_token:
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "error_code": "MAPBOX_KEY_MISSING",
                "message": "MAPBOX_ACCESS_TOKEN environment variable is not configured in Phatak Env.",
            },
        )

    mapbox_style_id = MAPBOX_TILE_STYLES.get(style, "streets-v12")
    cache_key = f"mapbox/{mapbox_style_id}/{z}/{x}/{y}"
    cached = _cache_get_tile(cache_key, _TILE_CACHE_TTL_SEC)
    if cached is not None:
        return Response(content=cached, media_type="image/png", headers={"Cache-Control": "public, max-age=1800"})

    url = f"{MAPBOX_STYLES_TILE_BASE}/{mapbox_style_id}/tiles/256/{z}/{x}/{y}@2x"
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(url, params={"access_token": mb_token})
            if resp.status_code == 200:
                _cache_put_tile(cache_key, resp.content)
                return Response(content=resp.content, media_type="image/png", headers={"Cache-Control": "public, max-age=1800"})
            if resp.status_code in (401, 403):
                return JSONResponse(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    content={"error_code": "MAPBOX_KEY_INVALID", "message": "Invalid or restricted Mapbox access token."},
                )
            return JSONResponse(
                status_code=status.HTTP_502_BAD_GATEWAY,
                content={"error_code": "MAPBOX_TILE_ERROR", "message": f"Mapbox tile server returned {resp.status_code}."},
            )
    except Exception as e:
        return JSONResponse(
            status_code=status.HTTP_502_BAD_GATEWAY,
            content={"error_code": "MAPBOX_UNREACHABLE", "message": f"Mapbox tile load failure: {e}"},
        )


@router.get("/tiles/{style}/{z}/{x}/{y}.png", summary="Authenticated TomTom Raster Tile Proxy")
async def proxy_tomtom_tile(
    style: str,
    z: int,
    x: int,
    y: int,
    authorization: Optional[str] = Header(None),
    token: Optional[str] = Query(None),
):
    verify_admin_token(authorization, token_query=token)

    clean_style = "night" if style.lower() == "night" else "main"
    if not TOMTOM_API_KEY:
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "error_code": "TOMTOM_KEY_MISSING",
                "message": "TOMTOM_API_KEY is not configured on the server.",
            },
        )

    cache_key = f"{clean_style}/{z}/{x}/{y}"
    now = time.time()
    if cache_key in _tile_cache:
        ts, img_bytes = _tile_cache[cache_key]
        if now - ts < _TILE_CACHE_TTL_SEC:
            _tile_cache.move_to_end(cache_key)
            return Response(content=img_bytes, media_type="image/png", headers={"Cache-Control": "public, max-age=1800"})

    url = f"{TOMTOM_TILE_BASE}/{clean_style}/{z}/{x}/{y}.png"
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(url, params={"key": TOMTOM_API_KEY, "tileSize": 256})
            if resp.status_code == 200:
                _tomtom_runtime_status["status"] = "ok"
                _tomtom_runtime_status["message"] = "TomTom Maps API connected."
                _tile_cache[cache_key] = (now, resp.content)
                while len(_tile_cache) > _TILE_CACHE_MAX:
                    _tile_cache.popitem(last=False)
                return Response(content=resp.content, media_type="image/png", headers={"Cache-Control": "public, max-age=1800"})
            if resp.status_code in (401, 403):
                _tomtom_runtime_status["status"] = "invalid_key"
                _tomtom_runtime_status["message"] = "Invalid or expired TomTom API key."
                return JSONResponse(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    content={"error_code": "TOMTOM_KEY_INVALID", "message": "Invalid or expired TomTom API key."},
                )
            return JSONResponse(
                status_code=status.HTTP_502_BAD_GATEWAY,
                content={"error_code": "TOMTOM_TILE_ERROR", "message": f"TomTom tile server returned {resp.status_code}."},
            )
    except Exception as e:
        return JSONResponse(
            status_code=status.HTTP_502_BAD_GATEWAY,
            content={"error_code": "TOMTOM_UNREACHABLE", "message": f"TomTom map load failure: {e}"},
        )


@router.get("/traffic-tiles/{z}/{x}/{y}.png", summary="Authenticated TomTom Live Traffic Flow Tile Proxy")
async def proxy_tomtom_traffic_tile(
    z: int,
    x: int,
    y: int,
    authorization: Optional[str] = Header(None),
    token: Optional[str] = Query(None),
):
    verify_admin_token(authorization, token_query=token)

    if not TOMTOM_API_KEY:
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"error_code": "TOMTOM_KEY_MISSING", "message": "TOMTOM_API_KEY not configured."},
        )

    cache_key = f"traffic/{z}/{x}/{y}"
    now = time.time()
    if cache_key in _tile_cache:
        ts, img_bytes = _tile_cache[cache_key]
        if now - ts < 90:  # 90s cache for live road traffic tiles
            _tile_cache.move_to_end(cache_key)
            return Response(content=img_bytes, media_type="image/png", headers={"Cache-Control": "public, max-age=90"})

    url = f"{TOMTOM_TRAFFIC_TILE_BASE}/{z}/{x}/{y}.png"
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(url, params={"key": TOMTOM_API_KEY, "tileSize": 256, "thickness": 6})
            if resp.status_code == 200:
                _tile_cache[cache_key] = (now, resp.content)
                while len(_tile_cache) > _TILE_CACHE_MAX:
                    _tile_cache.popitem(last=False)
                return Response(content=resp.content, media_type="image/png", headers={"Cache-Control": "public, max-age=90"})
            return JSONResponse(
                status_code=resp.status_code,
                content={"error_code": "TOMTOM_TRAFFIC_ERROR", "message": f"TomTom traffic tile returned {resp.status_code}."},
            )
    except Exception as e:
        return JSONResponse(
            status_code=status.HTTP_502_BAD_GATEWAY,
            content={"error_code": "TOMTOM_TRAFFIC_UNREACHABLE", "message": f"TomTom traffic load failure: {e}"},
        )


@tracks_router.get("/tracks", summary="Progressive In-Memory Railway Track Segments by Bounding Box / Radius & Zoom LOD")
async def get_progressive_tracks(
    min_lat: Optional[float] = Query(None, description="Southwest latitude"),
    min_lng: Optional[float] = Query(None, description="Southwest longitude"),
    max_lat: Optional[float] = Query(None, description="Northeast latitude"),
    max_lng: Optional[float] = Query(None, description="Northeast longitude"),
    center_lat: Optional[float] = Query(None, description="Center latitude (if using radius mode)"),
    center_lng: Optional[float] = Query(None, description="Center longitude (if using radius mode)"),
    radius_km: float = Query(15.0, ge=1.0, le=500.0, description="Radius in km for radius mode"),
    expand_km: float = Query(0.0, ge=0.0, le=100.0, description="Additional expansion buffer in km"),
    zoom: float = Query(12.0, ge=1.0, le=22.0, description="Map zoom level for LOD simplification"),
):
    return topology_store.query_tracks(
        min_lat=min_lat,
        min_lng=min_lng,
        max_lat=max_lat,
        max_lng=max_lng,
        center_lat=center_lat,
        center_lng=center_lng,
        radius_km=radius_km,
        expand_km=expand_km,
        zoom=zoom,
    )


@router.get("/tracks", summary="Admin Authenticated Progressive Railway Tracks")
async def get_admin_progressive_tracks(
    min_lat: Optional[float] = Query(None),
    min_lng: Optional[float] = Query(None),
    max_lat: Optional[float] = Query(None),
    max_lng: Optional[float] = Query(None),
    center_lat: Optional[float] = Query(None),
    center_lng: Optional[float] = Query(None),
    radius_km: float = Query(15.0, ge=1.0, le=500.0),
    expand_km: float = Query(0.0, ge=0.0, le=100.0),
    zoom: float = Query(12.0, ge=1.0, le=22.0),
    authorization: Optional[str] = Header(None),
):
    verify_admin_token(authorization)
    return topology_store.query_tracks(
        min_lat=min_lat,
        min_lng=min_lng,
        max_lat=max_lat,
        max_lng=max_lng,
        center_lat=center_lat,
        center_lng=center_lng,
        radius_km=radius_km,
        expand_km=expand_km,
        zoom=zoom,
    )


@router.get("/punjab-network", summary="Full Punjab Unbroken Railway Tracks, Stations & Crossings")
async def get_full_punjab_network(authorization: Optional[str] = Header(None)):
    verify_admin_token(authorization)
    return {
        "status": "ok",
        "tracks": [
            {"id": t["id"], "name": t["name"], "coords": t["coords"]}
            for t in topology_store.tracks
        ],
        "stations": topology_store.stations,
        "crossings": topology_store.crossings,
    }


@router.get("/topology", summary="Get City Railway Topology, Stations, Tracks, Crossings & Landmarks")
async def get_city_topology(
    city: str = Query("Dhariwal", description="Punjab city name"),
    authorization: Optional[str] = Header(None),
):
    verify_admin_token(authorization)
    topo = topology_store.get_city_topology(city)
    landmarks = await fetch_city_landmarks(
        topo["city"],
        topo["center"]["latitude"],
        topo["center"]["longitude"],
        topo["stations"],
    )
    topo["landmarks"] = landmarks
    topo["tomtom_status"] = _tomtom_runtime_status["status"]
    return topo


@router.get("/live", summary="Get Live Train GPS Telemetry & Station Crowd Levels")
async def get_city_live_data(
    city: str = Query("Dhariwal", description="Punjab city name"),
    simulate_gps_delay: bool = Query(False),
    simulate_train_offline: bool = Query(False),
    simulate_crowd_unavailable: bool = Query(False),
    authorization: Optional[str] = Header(None),
):
    verify_admin_token(authorization)
    topo = topology_store.get_city_topology(city)
    trains, train_status = await fetch_city_live_trains(
        topo["city"],
        topo,
        simulate_gps_delay=simulate_gps_delay,
        simulate_train_offline=simulate_train_offline,
    )
    crowd, crowd_status = await fetch_city_crowd_levels(
        topo["city"],
        topo["stations"],
        simulate_unavailable=simulate_crowd_unavailable,
    )
    crossings_live = evaluate_city_crossings_telemetry(
        topo["crossings"],
        trains,
        simulate_unavailable=simulate_crowd_unavailable,
    )

    warnings = []
    if _tomtom_runtime_status["status"] != "ok":
        warnings.append(_tomtom_runtime_status["message"])
    if train_status == "unavailable":
        warnings.append("Live location temporarily unavailable")
    elif not topo.get("track_geometry_available"):
        warnings.append("Train route data unavailable")
    if crowd_status == "unavailable":
        warnings.append("Crowd data unavailable")

    return {
        "status": "ok",
        "city": topo["city"],
        "trains": trains,
        "crowd": crowd,
        "crossings_live": crossings_live,
        "feed_health": {
            "tomtom_status": _tomtom_runtime_status["status"],
            "train_feed_status": train_status,
            "crowd_feed_status": crowd_status,
            "warnings": warnings,
        },
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


# ============================================================================
# WebSocket Live Stream Endpoint for /admin Map View
# ============================================================================

async def admin_map_websocket_handler(websocket: WebSocket) -> None:
    token = websocket.query_params.get("token", "").strip()
    payload = decode_access_token(token) if token else None
    if not payload or payload.get("role") != "admin":
        await websocket.close(code=4401)
        return

    await websocket.accept()
    city = websocket.query_params.get("city", "Dhariwal").strip() or "Dhariwal"
    interval_sec = max(2, min(30, int(websocket.query_params.get("interval", str(TRAIN_POLL_INTERVAL_SECONDS)))))
    paused = False
    sim_flags = {
        "gps_delay": False,
        "train_offline": False,
        "crowd_unavailable": False,
    }

    async def send_snapshot() -> None:
        topo = topology_store.get_city_topology(city)
        trains, train_status = await fetch_city_live_trains(
            topo["city"],
            topo,
            simulate_gps_delay=sim_flags["gps_delay"],
            simulate_train_offline=sim_flags["train_offline"],
        )
        crowd, crowd_status = await fetch_city_crowd_levels(
            topo["city"],
            topo["stations"],
            simulate_unavailable=sim_flags["crowd_unavailable"],
        )
        crossings_live = evaluate_city_crossings_telemetry(
            topo["crossings"],
            trains,
            simulate_unavailable=sim_flags["crowd_unavailable"],
        )
        await websocket.send_text(
            json.dumps({
                "type": "telemetry",
                "city": topo["city"],
                "trains": trains,
                "crowd": crowd,
                "crossings_live": crossings_live,
                "paused": paused,
                "feed_health": {
                    "tomtom_status": _tomtom_runtime_status["status"],
                    "train_feed_status": train_status,
                    "crowd_feed_status": crowd_status,
                },
                "timestamp": datetime.now(timezone.utc).isoformat(),
            })
        )

    try:
        await send_snapshot()

        while True:
            # Wait up to interval_sec for incoming client commands
            try:
                raw_msg = await asyncio.wait_for(websocket.receive_text(), timeout=float(interval_sec))
                msg = json.loads(raw_msg)
                action = (msg.get("action") or "").lower()

                if action == "ping":
                    await websocket.send_text(json.dumps({"type": "pong", "timestamp": datetime.now(timezone.utc).isoformat()}))
                elif action == "set_city" and msg.get("city"):
                    city = str(msg["city"]).strip()
                    await send_snapshot()
                elif action == "pause":
                    paused = True
                    await websocket.send_text(json.dumps({"type": "state", "paused": True}))
                elif action == "resume":
                    paused = False
                    await send_snapshot()
                elif action == "set_interval" and msg.get("interval"):
                    interval_sec = max(2, min(30, int(msg["interval"])))
                elif action == "set_sim_flags":
                    sim_flags["gps_delay"] = bool(msg.get("gps_delay", False))
                    sim_flags["train_offline"] = bool(msg.get("train_offline", False))
                    sim_flags["crowd_unavailable"] = bool(msg.get("crowd_unavailable", False))
                    await send_snapshot()
                elif action == "refresh":
                    await send_snapshot()
            except asyncio.TimeoutError:
                if not paused:
                    await send_snapshot()
            except json.JSONDecodeError:
                pass
    except WebSocketDisconnect:
        logger.info("Admin Map WebSocket disconnected.")
    except Exception as e:
        logger.debug(f"Admin Map WebSocket closed: {e}")
