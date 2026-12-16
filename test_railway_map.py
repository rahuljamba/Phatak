"""
Automated Tests for Admin Live Railway Map APIs, TomTom Proxy, Crowd Provider, and WebSocket Stream.
"""

import os
import sys
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from main import app
from auth import ADMIN_USERNAME, ADMIN_PASSWORD

client = TestClient(app)


def _get_admin_token() -> str:
    res = client.post("/apis/admin/login", json={"username": ADMIN_USERNAME, "password": ADMIN_PASSWORD})
    assert res.status_code == 200, res.text
    return res.json()["token"]


def test_admin_map_routes_and_auth():
    # /admin should return unified HTML with Left Sidebar + Crossing Map section
    r1 = client.get("/admin")
    assert r1.status_code == 200
    assert "tomtomRailwayMap" in r1.text
    assert "Crossing Map" in r1.text
    assert "adminSidebar" in r1.text
    assert "adminMapController.js" in r1.text

    # Separate /admin/map page should not exist
    r2 = client.get("/admin/map")
    assert r2.status_code == 404

    # Unauthenticated API requests must be rejected
    r_unauth = client.get("/apis/admin/map/config")
    assert r_unauth.status_code == 401
    print("✓ test_admin_map_routes_and_auth passed")


def test_map_config_and_topology():
    token = _get_admin_token()
    headers = {"Authorization": f"Bearer {token}"}

    cfg_res = client.get("/apis/admin/map/config", headers=headers)
    assert cfg_res.status_code == 200, cfg_res.text
    cfg = cfg_res.json()
    assert cfg["status"] == "ok"
    assert cfg["default_city"] == "Dhariwal"
    assert "mapbox_configured" in cfg
    assert "google_maps_configured" in cfg
    assert "Dhariwal" in cfg["available_cities"]
    assert "Ludhiana" in cfg["available_cities"]
    assert cfg["dataset_summary"]["tracks"] >= 1000
    assert cfg["dataset_summary"]["stations"] >= 300

    mb_health_res = client.get("/apis/admin/map/mapbox-health", headers=headers)
    assert mb_health_res.status_code == 200, mb_health_res.text
    assert mb_health_res.json()["status"] in ("ok", "missing_key", "invalid_key", "error")

    g_health_res = client.get("/apis/admin/map/google-health", headers=headers)
    assert g_health_res.status_code == 200, g_health_res.text
    assert g_health_res.json()["status"] in ("ok", "missing_key", "not_activated", "error")

    topo_dh_res = client.get("/apis/admin/map/topology?city=Dhariwal", headers=headers)
    assert topo_dh_res.status_code == 200, topo_dh_res.text
    topo_dh = topo_dh_res.json()
    assert topo_dh["city"] == "Dhariwal"
    assert len(topo_dh["crossings"]) == 5
    assert all((c.get("city") or "").lower() == "dhariwal" for c in topo_dh["crossings"])
    assert len(topo_dh["tracks"]) > 0

    topo_res = client.get("/apis/admin/map/topology?city=Ludhiana", headers=headers)
    assert topo_res.status_code == 200, topo_res.text
    topo = topo_res.json()
    assert topo["city"] == "Ludhiana"
    assert topo["track_geometry_available"] is True
    assert len(topo["tracks"]) > 0
    assert len(topo["stations"]) > 0
    assert len(topo["landmarks"]) > 0

    net_res = client.get("/apis/admin/map/punjab-network", headers=headers)
    assert net_res.status_code == 200, net_res.text
    net = net_res.json()
    assert len(net["tracks"]) >= 1000
    assert len(net["stations"]) >= 300
    assert len(net["crossings"]) >= 1800
    assert "short_name" in net["crossings"][0]
    assert len(net["crossings"][0]["short_name"]) <= 22

    # Static map photo markers must resolve
    for img_path in ("/static/images/phatak_gate.png", "/static/images/old_station.png", "/static/images/old_train.svg"):
        img_res = client.get(img_path)
        assert img_res.status_code == 200, img_path

    traffic_res = client.get("/apis/admin/map/traffic-tiles/12/2908/1680.png", headers=headers)
    assert traffic_res.status_code in (200, 401, 503)

    mapbox_tile_res = client.get("/apis/admin/map/mapbox-tiles/mapbox-streets/12/2908/1680.png", headers=headers)
    assert mapbox_tile_res.status_code in (200, 401, 503)
    print("✓ test_map_config_and_topology passed")


def test_live_trains_crowd_and_fallbacks():
    token = _get_admin_token()
    headers = {"Authorization": f"Bearer {token}"}

    live_res = client.get("/apis/admin/map/live?city=Dhariwal", headers=headers)
    assert live_res.status_code == 200, live_res.text
    data = live_res.json()
    assert data["city"] == "Dhariwal"
    assert len(data["trains"]) >= 1
    assert len(data["crowd"]) >= 1
    assert any(c["color"] == "red" for c in data["crowd"])
    assert "crossings_live" in data
    assert len(data["crossings_live"]) == 5
    assert all(cl["status_key"] in ("OPEN", "CLOSED", "CLOSING_SOON") for cl in data["crossings_live"])
    assert all(cl["status_key"] != "UNAVAILABLE" for cl in data["crossings_live"])
    assert all("dot_count" in cl and "traffic_level" in cl for cl in data["crossings_live"])
    sample_train = data["trains"][0]
    assert "raw_latitude" in sample_train
    assert "raw_longitude" in sample_train
    assert "route_coordinates" in sample_train

    # Crowd unavailable fallback simulation
    crowd_na = client.get("/apis/admin/map/live?city=Ludhiana&simulate_crowd_unavailable=true", headers=headers)
    assert crowd_na.status_code == 200
    crowd_data = crowd_na.json()
    assert crowd_data["feed_health"]["crowd_feed_status"] == "unavailable"
    assert all(c["color"] == "gray" for c in crowd_data["crowd"])
    assert all(cl["status_key"] == "UNAVAILABLE" for cl in crowd_data["crossings_live"])

    # Train offline fallback simulation
    train_off = client.get("/apis/admin/map/live?city=Ludhiana&simulate_train_offline=true", headers=headers)
    assert train_off.status_code == 200
    assert train_off.json()["feed_health"]["train_feed_status"] == "unavailable"
    assert "Live location temporarily unavailable" in train_off.json()["feed_health"]["warnings"]

    # Tile proxy without TOMTOM_API_KEY configured must fail gracefully (503) instead of exposing/crashing
    tile_res = client.get("/apis/admin/map/tiles/night/10/728/420.png", headers=headers)
    assert tile_res.status_code in (200, 401, 503)
    print("✓ test_live_trains_crowd_and_fallbacks passed")


def test_admin_map_websocket():
    token = _get_admin_token()
    with client.websocket_connect(f"/ws/admin/map?token={token}&city=Amritsar&interval=3") as ws:
        initial = ws.receive_json()
        assert initial["type"] == "telemetry"
        assert initial["city"] == "Amritsar"
        assert len(initial["trains"]) >= 1

        ws.send_json({"action": "ping"})
        pong = ws.receive_json()
        assert pong["type"] == "pong"

        ws.send_json({"action": "set_city", "city": "Jalandhar"})
        switched = ws.receive_json()
        assert switched["type"] == "telemetry"
        assert switched["city"] == "Jalandhar"
    print("✓ test_admin_map_websocket passed")


def test_mobile_ntes_corridor_endpoints():
    tt_res = client.get("/api/station/LDH/timetable")
    assert tt_res.status_code == 200, tt_res.text
    tt_data = tt_res.json()
    assert tt_data["station_code"] == "LDH"
    assert "trains" in tt_data

    st_res = client.get("/api/crossing/status?station_code=DHW&lat=31.9515&lon=75.3240")
    assert st_res.status_code == 200, st_res.text
    st_data = st_res.json()
    assert st_data["accuracy"] >= 85
    assert st_data["status"] in ("OPEN", "CLOSED", "APPROACHING")

    with client.websocket_connect("/ws/city/dhariwal?station_code=DHW") as ws:
        init_msg = ws.receive_json()
        assert init_msg["type"] == "city_status_update"
        assert init_msg["data"]["accuracy"] >= 85
        ws.send_text("ping")
        assert ws.receive_text() == "pong"
    print("✓ test_mobile_ntes_corridor_endpoints passed")


def test_progressive_tracks_and_lod():
    import time
    t0 = time.perf_counter()
    # 1. City-level zoomed-in bbox (~Dhariwal): should return only a small subset with full precision
    city_res = client.get("/apis/tracks?min_lat=31.90&min_lng=75.25&max_lat=32.00&max_lng=75.40&zoom=13.0")
    elapsed_ms = (time.perf_counter() - t0) * 1000
    assert city_res.status_code == 200, city_res.text
    city_data = city_res.json()
    assert city_data["lod"] == "full"
    assert 1 <= city_data["count"] < 80, city_data["count"]
    assert city_data["total_tracks"] >= 1000
    assert elapsed_ms < 250, f"Too slow: {elapsed_ms:.1f}ms"

    # 2. Expanded corridor + mid zoom (< 9): medium LOD and strictly more tracks
    mid_res = client.get("/apis/tracks?min_lat=31.50&min_lng=74.90&max_lat=32.30&max_lng=75.75&zoom=8.2")
    assert mid_res.status_code == 200, mid_res.text
    mid_data = mid_res.json()
    assert mid_data["lod"] == "medium"
    assert mid_data["count"] > city_data["count"]

    # 3. State-wide zoom (< 7.5): low LOD covering all Punjab tracks cleanly
    full_low_res = client.get("/apis/tracks?min_lat=29.2&min_lng=73.6&max_lat=32.8&max_lng=77.2&zoom=6.5")
    full_hi_res = client.get("/apis/tracks?min_lat=29.2&min_lng=73.6&max_lat=32.8&max_lng=77.2&zoom=12.0")
    assert full_low_res.status_code == 200 and full_hi_res.status_code == 200
    low_d = full_low_res.json()
    hi_d = full_hi_res.json()
    assert low_d["lod"] == "low" and hi_d["lod"] == "full"
    assert low_d["count"] == hi_d["count"] == hi_d["total_tracks"]
    low_pts = sum(len(t["coords"]) for t in low_d["tracks"])
    hi_pts = sum(len(t["coords"]) for t in hi_d["tracks"])
    assert low_pts < hi_pts, f"Expected LOD reduction: low={low_pts} vs full={hi_pts}"

    # 4. Radius-based filtering mode
    rad_res = client.get("/apis/tracks?center_lat=31.9515&center_lng=75.3240&radius_km=25&zoom=11")
    assert rad_res.status_code == 200, rad_res.text
    assert rad_res.json()["count"] >= city_data["count"]
    print(f"✓ test_progressive_tracks_and_lod passed ({city_data['count']} city -> {mid_data['count']} mid -> {low_d['count']} Punjab, lowPts={low_pts}/{hi_pts}, {elapsed_ms:.1f}ms)")


def test_crossing_no_fake_unavailable_and_hysteresis():
    import railway_map
    railway_map._crossing_state_cache.clear()
    crossing = [{"id": "TEST-LC-1", "short_name": "Test Phatak", "latitude": 31.9515, "longitude": 75.3240}]

    # 1. Train at 0.85 km -> enters CLOSED
    t_close = [{"train_number": "14634", "train_name": "Test Exp", "raw_latitude": 31.9515 - (0.85 / 111.139), "raw_longitude": 75.3240, "raw_speed_kmh": 60.0, "heading_deg": 0.0}]
    res1 = railway_map.evaluate_city_crossings_telemetry(crossing, t_close)
    assert res1[0]["status_key"] == "CLOSED", res1

    # 2. Sudden GPS bounce out to 1.05 km (< 1.25 km hysteresis threshold) -> must stay CLOSED (no Red<->Orange flicker)
    t_bounce = [{"train_number": "14634", "train_name": "Test Exp", "raw_latitude": 31.9515 - (1.05 / 111.139), "raw_longitude": 75.3240, "raw_speed_kmh": 60.0, "heading_deg": 0.0}]
    res2 = railway_map.evaluate_city_crossings_telemetry(crossing, t_bounce)
    assert res2[0]["status_key"] == "CLOSED", res2

    # 3. No live trains -> strict last-resort UNAVAILABLE fallback
    res_na = railway_map.evaluate_city_crossings_telemetry(crossing, [])
    assert res_na[0]["status_key"] == "UNAVAILABLE", res_na
    railway_map._crossing_state_cache.clear()
    print("✓ test_crossing_no_fake_unavailable_and_hysteresis passed")


if __name__ == "__main__":
    print("Running Live Railway Map Test Suite...")
    test_admin_map_routes_and_auth()
    test_map_config_and_topology()
    test_live_trains_crowd_and_fallbacks()
    test_admin_map_websocket()
    test_mobile_ntes_corridor_endpoints()
    test_progressive_tracks_and_lod()
    test_crossing_no_fake_unavailable_and_hysteresis()
    print("\nALL LIVE RAILWAY MAP TESTS PASSED SUCCESSFULLY!")
