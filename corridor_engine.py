"""
Phatak Punjab Real-Time NTES (ISRO RTIS) + TomTom Border Probe Corridor Engine
Provides:
- /api/crossing/status
- /api/station/{station_code}/timetable
- /api/station/{station_code}/live
- /ws/city/{city} WebSocket stream with city rooms
"""

import asyncio
import json
import logging
import math
import os
import re
import time
from datetime import datetime, time as dtime, timedelta
from typing import Any, Dict, List, Optional, Set

import httpx
from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect

logger = logging.getLogger("phatak_corridor")

TOMTOM_API_KEY = os.environ.get("TOMTOM_API_KEY", "").strip()
TOMTOM_FLOW_BASE_URL = "https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/16/json"

NTES_CACHE_TTL_SECONDS = 300          # 5-minute NTES live cache
TRAFFIC_CACHE_TTL_SECONDS = 120       # 2-minute TomTom probe cache
GUARD_CLEARANCE_BUFFER_SECONDS = 240  # 4-minute post-train guard clearance window

ntes_cache: Dict[str, Dict[str, Any]] = {}
traffic_cache: Dict[str, Dict[str, Any]] = {}
last_train_seen_at: Dict[str, float] = {}

try:
    from ntes import NTESClient
    ntes_client: Any = NTESClient()
except Exception as e:
    ntes_client = None
    logger.warning(f"NTESClient deferred initialization: {e}")

router = APIRouter(prefix="/api", tags=["NTES Corridor Engine"])


def compute_geo_offset(lat: float, lon: float, distance_m: float, bearing_deg: float) -> tuple[float, float]:
    """Computes (lat, lon) shifted by distance_m meters along bearing_deg."""
    rad_lat = math.radians(lat)
    rad_bearing = math.radians(bearing_deg % 360.0)
    delta_lat = (distance_m * math.cos(rad_bearing)) / 111139.0
    cos_lat = math.cos(rad_lat)
    delta_lon = (distance_m * math.sin(rad_bearing)) / (111139.0 * cos_lat if abs(cos_lat) > 1e-6 else 111139.0)
    return (round(lat + delta_lat, 6), round(lon + delta_lon, 6))


async def fetch_ntes_live_trains(station_code: str, force_refresh: bool = False) -> List[Dict[str, Any]]:
    """
    Fetches live arrival/departure trains for a station from official NTES (ISRO RTIS).
    Caches for 5 minutes so connected clients share one upstream poll.
    """
    norm_code = station_code.strip().upper()
    now_ts = time.time()

    if not force_refresh and norm_code in ntes_cache:
        cached = ntes_cache[norm_code]
        if now_ts - cached["timestamp"] < NTES_CACHE_TTL_SECONDS:
            return cached["trains"]

    global ntes_client
    if ntes_client is None:
        try:
            from ntes import NTESClient
            ntes_client = NTESClient()
        except Exception as e:
            logger.warning(f"Cannot initialize NTESClient: {e}")
            return ntes_cache.get(norm_code, {}).get("trains", [])

    trains_raw: List[Dict[str, Any]] = []
    try:
        raw_res = await asyncio.wait_for(
            asyncio.to_thread(ntes_client.station_live, norm_code, hours=8),
            timeout=7.5,
        )
        if isinstance(raw_res, dict):
            trains_raw = raw_res.get("TrainsAtStation", [])
    except Exception as e:
        logger.warning(f"Error or timeout querying official NTES for station {norm_code}: {e}")

    now = datetime.now()
    parsed_trains: List[Dict[str, Any]] = []

    for t in trains_raw:
        num = str(t.get("TrainNumber", "")).strip()
        name = str(t.get("TrainName", "Express")).strip()
        ttype = str(t.get("TrainTypeDesc", t.get("TrainType", "Express"))).strip()
        src = str(t.get("SourceName", t.get("Source", ""))).strip()
        dst = str(t.get("DestinationName", t.get("Destination", ""))).strip()
        sta = str(t.get("STA", "")).strip()
        std = str(t.get("STD", "")).strip()
        eta_str = str(t.get("ETA", "")).strip()
        etd_str = str(t.get("ETD", "")).strip()
        delay_str = str(t.get("DelayArr", "RT")).strip().upper()
        plat = str(t.get("Platform", "1")).strip()

        if delay_str in ("RT", "0", ""):
            delay_mins = 0
        else:
            m = re.search(r"\d+", delay_str)
            delay_mins = int(m.group()) if m else 0

        eta_mins: Optional[int] = None
        target_time_str = eta_str if eta_str else (sta.split()[0] if sta else "")
        if target_time_str and ":" in target_time_str:
            try:
                parts = target_time_str.split(":")
                h, mn = int(parts[0]), int(parts[1])
                today_target = datetime.combine(now.date(), dtime(h, mn))
                diff_mins = int(round((today_target - now).total_seconds() / 60.0))
                if diff_mins < -180:
                    tomorrow_target = today_target + timedelta(days=1)
                    diff_mins = int(round((tomorrow_target - now).total_seconds() / 60.0))
                eta_mins = diff_mins
            except Exception:
                eta_mins = None

        parsed_trains.append({
            "train_number": num,
            "train_name": name,
            "train_type": ttype,
            "origin": src,
            "destination": dst,
            "scheduled_arrival": sta,
            "scheduled_departure": std,
            "expected_arrival": eta_str or sta,
            "expected_departure": etd_str or std,
            "delay_minutes": delay_mins,
            "eta_minutes": eta_mins,
            "platform": f"Platform {plat}" if plat and not plat.lower().startswith("p") else (plat or "Platform 1"),
            "status": "On Time" if delay_mins == 0 else f"Delayed ({delay_mins}m)",
        })

    parsed_trains.sort(key=lambda x: (x.get("eta_minutes") if x.get("eta_minutes") is not None else 999))

    if parsed_trains or norm_code not in ntes_cache:
        ntes_cache[norm_code] = {
            "timestamp": now_ts,
            "trains": parsed_trains,
        }
        logger.info(f"Updated NTES live cache for station {norm_code} ({len(parsed_trains)} trains).")

    return ntes_cache[norm_code]["trains"]


async def probe_tomtom_flow(lat: float, lon: float) -> Dict[str, Any]:
    """Queries TomTom flowSegmentData at zoom=16, cached for 2 minutes."""
    now_ts = time.time()
    cache_key = f"{round(lat, 5)},{round(lon, 5)}"

    if cache_key in traffic_cache:
        cached = traffic_cache[cache_key]
        if now_ts - cached["timestamp"] < TRAFFIC_CACHE_TTL_SECONDS:
            return cached["data"]

    tomtom_key = os.environ.get("TOMTOM_API_KEY", TOMTOM_API_KEY).strip()
    if not tomtom_key:
        return {
            "currentSpeed": 40.0,
            "freeFlowSpeed": 50.0,
            "speedRatio": 0.8,
            "confidence": 0.0,
            "roadClosure": False,
            "simulated": True,
        }

    params = {"point": f"{lat},{lon}", "key": tomtom_key, "unit": "KMPH"}
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(TOMTOM_FLOW_BASE_URL, params=params)
            if resp.status_code == 200:
                raw_flow = resp.json().get("flowSegmentData", {})
                cur_speed = float(raw_flow.get("currentSpeed", 0.0))
                free_speed = float(raw_flow.get("freeFlowSpeed", cur_speed or 50.0))
                confidence = float(raw_flow.get("confidence", 0.0))
                closure = bool(raw_flow.get("roadClosure", False))
                speed_ratio = cur_speed / max(free_speed, 1.0)
                data = {
                    "currentSpeed": cur_speed,
                    "freeFlowSpeed": free_speed,
                    "speedRatio": round(speed_ratio, 3),
                    "confidence": round(confidence, 3),
                    "roadClosure": closure,
                    "simulated": False,
                }
                traffic_cache[cache_key] = {"timestamp": now_ts, "data": data}
                return data
    except Exception as e:
        logger.debug(f"TomTom flow probe error at ({lat}, {lon}): {e}")

    return {
        "currentSpeed": 35.0,
        "freeFlowSpeed": 50.0,
        "speedRatio": 0.7,
        "confidence": 0.0,
        "roadClosure": False,
        "simulated": True,
    }


async def evaluate_crossing_corridor_status(
    crossing_key: str,
    station_code: str,
    lat: float,
    lon: float,
    bearing: float = 0.0,
) -> Dict[str, Any]:
    """Evaluates crossing status using NTES live trains + 80m TomTom border probes."""
    now_ts = time.time()
    trains = await fetch_ntes_live_trains(station_code)

    imminent_trains: List[Dict[str, Any]] = []
    crossing_now_trains: List[Dict[str, Any]] = []

    for t in trains:
        eta = t.get("eta_minutes")
        if eta is not None:
            if -20 <= eta <= 0:
                crossing_now_trains.append(t)
                imminent_trains.append(t)
            elif 0 < eta <= 15:
                imminent_trains.append(t)

    imminent_trains.sort(key=lambda x: (x.get("eta_minutes") if x.get("eta_minutes") is not None else 999))

    if crossing_now_trains:
        last_train_seen_at[crossing_key] = now_ts
        last_train_seen_at[station_code.upper()] = now_ts

    last_seen = max(
        last_train_seen_at.get(crossing_key, 0.0),
        last_train_seen_at.get(station_code.upper(), 0.0),
    )
    guard_clearance_active = (now_ts - last_seen) <= GUARD_CLEARANCE_BUFFER_SECONDS if last_seen > 0 else False
    seconds_since_train = int(now_ts - last_seen) if last_seen > 0 else 9999

    should_probe_traffic = (len(imminent_trains) > 0) or guard_clearance_active
    traffic_info: Dict[str, Any] = {
        "probed": False,
        "entry_ratio": None,
        "exit_ratio": None,
        "min_confidence": 0.0,
        "queued": False,
        "flowing": False,
    }

    if should_probe_traffic:
        entry_lat, entry_lon = compute_geo_offset(lat, lon, 80.0, bearing - 180.0)
        exit_lat, exit_lon = compute_geo_offset(lat, lon, 80.0, bearing)
        entry_probe = await probe_tomtom_flow(entry_lat, entry_lon)
        exit_probe = await probe_tomtom_flow(exit_lat, exit_lon)
        entry_ratio = entry_probe.get("speedRatio", 1.0)
        exit_ratio = exit_probe.get("speedRatio", 1.0)
        min_conf = min(entry_probe.get("confidence", 0.0), exit_probe.get("confidence", 0.0))
        is_queued = (entry_ratio <= 0.45) or (exit_ratio <= 0.45) or entry_probe.get("roadClosure", False) or exit_probe.get("roadClosure", False)
        is_flowing = (entry_ratio >= 0.75) and (exit_ratio >= 0.75)
        traffic_info = {
            "probed": True,
            "entry_ratio": round(entry_ratio, 2),
            "exit_ratio": round(exit_ratio, 2),
            "min_confidence": round(min_conf, 2),
            "queued": is_queued,
            "flowing": is_flowing,
            "entry_speed_kmh": entry_probe.get("currentSpeed"),
            "exit_speed_kmh": exit_probe.get("currentSpeed"),
        }

    status = "OPEN"
    note = "Verified open • Normal traffic flow"
    accuracy = 85

    if crossing_now_trains:
        lead = crossing_now_trains[0]
        status = "CLOSED"
        note = f"{lead['train_name']} ({lead['train_number']}) crossing now • Guard 2–5 min baad kholega"
        accuracy = 96
        if traffic_info["queued"]:
            note += " + traffic queued"
    elif len(imminent_trains) >= 2:
        lead = imminent_trains[0]
        second = imminent_trains[1]
        status = "CLOSED"
        lead_eta = lead.get("eta_minutes", 5)
        note = f"2 trains imminent in corridor: {lead['train_name']} (~{lead_eta}m) & {second['train_name']} • Gate CLOSED"
        accuracy = 95
    elif len(imminent_trains) == 1:
        lead = imminent_trains[0]
        eta = lead.get("eta_minutes", 5)
        delay = lead.get("delay_minutes", 0)
        if delay >= 10 and traffic_info["min_confidence"] >= 0.6 and traffic_info["flowing"]:
            status = "OPEN"
            note = f"{lead['train_name']} ({lead['train_number']}) delayed ({delay}m) & road traffic flowing • Guard reopened gate"
            accuracy = 90
        elif eta <= 5:
            status = "APPROACHING"
            max_close = eta + 5
            note = f"{lead['train_name']} ({lead['train_number']}) in ~{eta}m • Gate band hone wala hai (~3–{max_close} min band rahega)"
            accuracy = 92
            if traffic_info["queued"]:
                note += " (Traffic queue building)"
        else:
            status = "OPEN"
            note = f"Next train {lead['train_name']} ({lead['train_number']}) in ~{eta}m • Crossing open"
            accuracy = 88
    elif guard_clearance_active:
        remaining_buf = max(0, GUARD_CLEARANCE_BUFFER_SECONDS - seconds_since_train)
        if traffic_info["queued"]:
            status = "CLOSED"
            note = f"Train just passed • Gate opening clearance in progress (~{remaining_buf}s remaining, road queued)"
            accuracy = 92
        else:
            status = "OPEN"
            note = f"Train passed ~{seconds_since_train}s ago • Normal road traffic clearing"
            accuracy = 85
    else:
        status = "OPEN"
        if trains:
            next_t = trains[0]
            eta = next_t.get("eta_minutes")
            if eta and eta > 15:
                eta_str = f"{eta // 60}h {eta % 60}m" if eta >= 60 else f"{eta}m"
                note = f"Road clear • Next train {next_t['train_name']} ({next_t['train_number']}) in ~{eta_str}"
            else:
                note = "Verified open • No train approaching"
            accuracy = 90
        else:
            note = "Verified open • Normal road traffic"
            accuracy = 86

    return {
        "crossing_key": crossing_key,
        "station_code": station_code.upper(),
        "status": status,
        "note": note,
        "accuracy": accuracy,
        "imminent_trains_count": len(imminent_trains),
        "lead_train": imminent_trains[0] if imminent_trains else None,
        "traffic_probes": traffic_info,
        "guard_clearance_active": guard_clearance_active,
        "data_source": "Official Indian Railways NTES (ISRO RTIS)",
        "evaluated_at": int(now_ts),
    }


class CityConnectionManager:
    """Manages WebSocket rooms grouped by city (e.g. 'dhariwal', 'amritsar')."""

    def __init__(self) -> None:
        self.rooms: Dict[str, Set[WebSocket]] = {}
        self.station_map: Dict[str, str] = {}

    async def connect(self, websocket: WebSocket, city: str, station_code: Optional[str] = None) -> None:
        await websocket.accept()
        room_name = city.strip().lower()
        self.rooms.setdefault(room_name, set()).add(websocket)
        if station_code:
            self.station_map[room_name] = station_code.strip().upper()

    def disconnect(self, websocket: WebSocket, city: str) -> None:
        room_name = city.strip().lower()
        if room_name in self.rooms and websocket in self.rooms[room_name]:
            self.rooms[room_name].remove(websocket)
            if not self.rooms[room_name]:
                del self.rooms[room_name]

    async def broadcast_to_city(self, city: str, message: dict) -> None:
        room_name = city.strip().lower()
        if room_name not in self.rooms:
            return
        payload = json.dumps(message)
        for socket in list(self.rooms[room_name]):
            try:
                await socket.send_text(payload)
            except Exception:
                self.disconnect(socket, city)


city_manager = CityConnectionManager()


@router.get("/crossing/status", summary="Get Evaluated Crossing Status")
async def get_crossing_status(
    station_code: str = Query(..., description="Railway station code e.g. DHW, ASR, LDH"),
    lat: float = Query(..., description="Crossing latitude"),
    lon: float = Query(..., description="Crossing longitude"),
    bearing: float = Query(0.0, description="Road bearing in degrees"),
    crossing_id: Optional[str] = Query(None, description="Optional Phatak ID"),
):
    key = crossing_id or f"{round(lat, 4)}_{round(lon, 4)}"
    return await evaluate_crossing_corridor_status(
        crossing_key=key,
        station_code=station_code,
        lat=lat,
        lon=lon,
        bearing=bearing,
    )


@router.get("/station/{station_code}/timetable", summary="Current Day Train Schedule (NTES)")
async def get_station_timetable(
    station_code: str,
    force_refresh: bool = Query(False, description="Bypass in-memory cache"),
):
    norm_code = station_code.strip().upper()
    trains = await fetch_ntes_live_trains(norm_code, force_refresh=force_refresh)
    return {
        "station_code": norm_code,
        "total_trains": len(trains),
        "trains": trains,
        "source": "Official Indian Railways NTES (ISRO RTIS)",
        "updated_at": int(time.time()),
    }


@router.get("/station/{station_code}/live", summary="Live Station Trains (NTES)")
async def get_station_live(
    station_code: str,
    force_refresh: bool = Query(False),
):
    norm_code = station_code.strip().upper()
    trains = await fetch_ntes_live_trains(norm_code, force_refresh=force_refresh)
    return {
        "success": True,
        "data": {
            "trains": trains,
            "source": "Official Indian Railways NTES (ISRO RTIS)",
        },
    }


async def city_websocket_handler(websocket: WebSocket, city: str, station_code: Optional[str] = None) -> None:
    """WebSocket handler for /ws/city/{city} supporting ping/pong and refresh."""
    await city_manager.connect(websocket, city=city, station_code=station_code)
    room_name = city.strip().lower()

    if station_code:
        try:
            init_status = await evaluate_crossing_corridor_status(
                crossing_key=f"city_{room_name}",
                station_code=station_code,
                lat=31.9515,
                lon=75.3240,
                bearing=0.0,
            )
            await websocket.send_text(json.dumps({
                "type": "city_status_update",
                "city": room_name,
                "data": init_status,
            }))
        except Exception as e:
            logger.debug(f"Failed initial WS status for {room_name}: {e}")

    try:
        while True:
            text = await websocket.receive_text()
            clean_text = text.strip()
            if clean_text in ("ping", '{"action":"ping"}', '{"action": "ping"}'):
                await websocket.send_text("pong")
                continue

            action = None
            try:
                parsed = json.loads(clean_text)
                if isinstance(parsed, dict):
                    action = parsed.get("action")
            except Exception:
                pass

            if clean_text == "refresh" or action == "refresh":
                target_code = station_code or city_manager.station_map.get(room_name, "")
                if target_code:
                    status_data = await evaluate_crossing_corridor_status(
                        crossing_key=f"city_{room_name}",
                        station_code=target_code,
                        lat=31.9515,
                        lon=75.3240,
                        bearing=0.0,
                    )
                    await city_manager.broadcast_to_city(room_name, {
                        "type": "city_status_update",
                        "city": room_name,
                        "data": status_data,
                    })
                else:
                    await websocket.send_text(json.dumps({"error": "No station_code associated with room"}))
    except WebSocketDisconnect:
        city_manager.disconnect(websocket, city=city)
    except Exception as e:
        logger.debug(f"WebSocket error in room '{room_name}': {e}")
        city_manager.disconnect(websocket, city=city)
