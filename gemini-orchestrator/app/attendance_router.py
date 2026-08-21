"""FastAPI Attendance Module router (Phase 1 & Phase 2 & Phase 3).

Deterministic REST routes for check-in, check-out, manual corrections, auto-absent processing,
today's roster, branch shift settings, selfie/geofence validations, and structured leave workflows.
"""
from __future__ import annotations

import math
import logging
import os
from datetime import date, datetime, timedelta
from typing import Any, Optional

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, Field

from .auth import AuthContext, AuthError, verify_supabase_jwt
from .supa import tenant_client

logger = logging.getLogger("hivance.attendance")

router = APIRouter(prefix="/api/attendance", tags=["attendance"])


def _auth(authorization: Optional[str]) -> AuthContext:
    try:
        return verify_supabase_jwt(authorization)
    except AuthError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc)) from exc


def haversine_distance_meters(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371000.0  # meters
    d_lat = math.radians(lat2 - lat1)
    d_lng = math.radians(lng2 - lng1)
    a = (
        math.sin(d_lat / 2.0) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lng / 2.0) ** 2
    )
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))
    return r * c


class CheckInRequest(BaseModel):
    user_id: Optional[str] = Field(default=None, description="Target staff user_id for manual proxy mark")
    in_method: str = Field(default="self", description="'self' or 'manual'")
    in_photo_url: Optional[str] = None
    in_lat: Optional[float] = None
    in_lng: Optional[float] = None


class CheckOutRequest(BaseModel):
    user_id: Optional[str] = Field(default=None, description="Target staff user_id for manual proxy mark")
    out_method: str = Field(default="self", description="'self' or 'manual'")
    out_photo_url: Optional[str] = None
    out_lat: Optional[float] = None
    out_lng: Optional[float] = None


class CorrectionRequest(BaseModel):
    target_table: str = Field(description="'attendance' or 'attendance_sessions'")
    target_id: str = Field(description="UUID of the row being corrected")
    reason: str = Field(description="Non-empty explanation for audit log")
    updates: dict[str, Any] = Field(description="Fields to update")


class SettingsUpdateRequest(BaseModel):
    shift_name: Optional[str] = "Default Shift"
    shift_start: str = "10:00"
    shift_end: Optional[str] = None
    grace_period_minutes: int = 15
    half_day_threshold_minutes: Optional[int] = 240
    auto_absent_cutoff: Optional[str] = "14:00"
    attendance_mode: str = "session"
    self_checkin_enabled: bool = False
    require_photo_on_checkin: bool = False
    require_geofence: bool = False
    geofence_lat: Optional[float] = None
    geofence_lng: Optional[float] = None
    geofence_radius_meters: Optional[int] = 100
    week_off_days: list[int] = [0]


class LeaveCreateRequest(BaseModel):
    leave_type_id: str
    start_date: str
    end_date: str
    reason: Optional[str] = None


class LeaveStatusUpdateRequest(BaseModel):
    status: str = Field(description="'approved' or 'rejected'")


@router.post("/checkin")
async def checkin_endpoint(
    req: CheckInRequest, authorization: Optional[str] = Header(default=None)
) -> dict:
    auth = _auth(authorization)
    client = tenant_client(auth.raw_jwt)
    
    target_user = req.user_id if (req.user_id and req.in_method == "manual") else auth.user_id
    
    if req.in_method == "manual" and target_user != auth.user_id:
        if auth.role not in ("owner", "manager", "receptionist"):
            raise HTTPException(status_code=403, detail="Only owner, manager, or receptionist can mark attendance for others")

    set_res = client.table("attendance_settings").select("*").eq("branch_id", auth.branch_id).eq("is_active", True).limit(1).execute()
    settings = set_res.data[0] if set_res.data else {}

    if req.in_method == "self":
        if settings.get("require_photo_on_checkin") and not req.in_photo_url:
            raise HTTPException(status_code=400, detail="Selfie photo is required for check-in on this branch")
        
        if settings.get("require_geofence"):
            target_lat = settings.get("geofence_lat")
            target_lng = settings.get("geofence_lng")
            radius = settings.get("geofence_radius_meters") or 100
            if target_lat is not None and target_lng is not None:
                if req.in_lat is None or req.in_lng is None:
                    raise HTTPException(status_code=400, detail="GPS location coordinates required for geofenced check-in")
                dist = haversine_distance_meters(req.in_lat, req.in_lng, target_lat, target_lng)
                if dist > radius:
                    raise HTTPException(status_code=400, detail=f"Location validation failed: {int(dist)}m away from salon (radius: {radius}m)")

    open_res = client.table("attendance_sessions").select("id").eq("user_id", target_user).is_("out_time", "null").execute()
    if open_res.data:
        raise HTTPException(status_code=400, detail="Staff member is already checked in with an open session")

    today_str = date.today().isoformat()
    count_res = client.table("attendance_sessions").select("id", count="exact").eq("user_id", target_user).eq("attendance_date", today_str).execute()
    next_seq = (count_res.count or 0) + 1

    payload = {
        "org_id": auth.org_id,
        "branch_id": auth.branch_id,
        "user_id": target_user,
        "attendance_date": today_str,
        "session_seq": next_seq,
        "in_method": req.in_method,
        "in_marked_by": auth.user_id,
        "in_photo_url": req.in_photo_url,
        "in_lat": req.in_lat,
        "in_lng": req.in_lng,
    }

    res = client.table("attendance_sessions").insert(payload).execute()
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to create check-in session")

    client.rpc("compute_daily_attendance_status", {
        "p_user_id": target_user,
        "p_branch_id": auth.branch_id,
        "p_date": today_str
    }).execute()

    return {"ok": True, "session": res.data[0]}


@router.post("/checkout")
async def checkout_endpoint(
    req: CheckOutRequest, authorization: Optional[str] = Header(default=None)
) -> dict:
    auth = _auth(authorization)
    client = tenant_client(auth.raw_jwt)
    
    target_user = req.user_id if (req.user_id and req.out_method == "manual") else auth.user_id

    if req.out_method == "manual" and target_user != auth.user_id:
        if auth.role not in ("owner", "manager", "receptionist"):
            raise HTTPException(status_code=403, detail="Only owner, manager, or receptionist can check out for others")

    open_res = client.table("attendance_sessions").select("*").eq("user_id", target_user).is_("out_time", "null").execute()
    if not open_res.data:
        raise HTTPException(status_code=400, detail="No active open check-in session found to check out")

    session = open_res.data[0]
    in_dt = datetime.fromisoformat(session["in_time"].replace("Z", "+00:00"))
    out_dt = datetime.now(in_dt.tzinfo)
    duration_mins = max(1, int((out_dt - in_dt).total_seconds() / 60))

    update_payload = {
        "out_time": out_dt.isoformat(),
        "out_method": req.out_method,
        "out_marked_by": auth.user_id,
        "out_photo_url": req.out_photo_url,
        "out_lat": req.out_lat,
        "out_lng": req.out_lng,
        "duration_minutes": duration_mins
    }

    res = client.table("attendance_sessions").update(update_payload).eq("id", session["id"]).execute()

    today_str = session["attendance_date"]
    client.rpc("compute_daily_attendance_status", {
        "p_user_id": target_user,
        "p_branch_id": auth.branch_id,
        "p_date": today_str
    }).execute()

    return {"ok": True, "session": res.data[0]}


@router.post("/correct")
async def correction_endpoint(
    req: CorrectionRequest, authorization: Optional[str] = Header(default=None)
) -> dict:
    auth = _auth(authorization)
    if auth.role not in ("owner", "manager"):
        raise HTTPException(status_code=403, detail="Only owner or manager can execute attendance corrections")

    reason = req.reason.strip()
    if not reason:
        raise HTTPException(status_code=400, detail="A non-empty correction reason is required for the audit log")

    if req.target_table not in ("attendance", "attendance_sessions"):
        raise HTTPException(status_code=400, detail="Invalid correction target table")

    client = tenant_client(auth.raw_jwt)
    req_updates = dict(req.updates)
    req_updates["is_manually_corrected"] = True

    res = client.table(req.target_table).update(req_updates).eq("id", req.target_id).execute()
    if not res.data:
        raise HTTPException(status_code=404, detail=f"Target row in {req.target_table} not found or permission denied")

    return {"ok": True, "updated": res.data[0]}


@router.post("/process-auto-absent")
async def process_auto_absent_endpoint(request: Request) -> dict:
    cron_key = os.environ.get("CRON_TRIGGER_KEY", "").strip()
    header_key = request.headers.get("x-cron-key", "").strip()
    if cron_key and header_key != cron_key:
        raise HTTPException(status_code=401, detail="Unauthorized cron invocation")

    from .supa import get_service_role_client
    service_client = get_service_role_client()
    res = service_client.rpc("process_auto_absent_attendance", {}).execute()
    return {"ok": True, "processed_count": res.data or 0}


@router.get("/today")
async def today_roster_endpoint(authorization: Optional[str] = Header(default=None)) -> dict:
    auth = _auth(authorization)
    client = tenant_client(auth.raw_jwt)
    today_str = date.today().isoformat()

    staff_items = []
    # 1. Try staff_branch_assignments first
    branch_res = client.table("staff_branch_assignments").select("user_id, users(id, display_name, full_name, role_name)").eq("branch_id", auth.branch_id).execute()
    if branch_res.data:
        staff_items = branch_res.data
    else:
        # 2. Fallback to memberships for the organization
        mem_res = client.table("memberships").select("user_id, role, users(id, display_name, full_name, role_name)").eq("org_id", auth.org_id).eq("is_active", True).execute()
        if mem_res.data:
            staff_items = mem_res.data

    att_res = client.table("attendance").select("*").eq("branch_id", auth.branch_id).eq("attendance_date", today_str).execute()
    att_map = {a["user_id"]: a for a in (att_res.data or [])}

    open_res = client.table("attendance_sessions").select("*").eq("branch_id", auth.branch_id).eq("attendance_date", today_str).is_("out_time", "null").execute()
    open_map = {s["user_id"]: s for s in (open_res.data or [])}

    roster = []
    for item in staff_items:
        u = item.get("users") or {}
        u_id = u.get("id") or item.get("user_id")
        name = u.get("display_name") or u.get("full_name") or "Staff"
        role = u.get("role_name") or item.get("role") or "STAFF"

        att = att_map.get(u_id, {})
        open_sess = open_map.get(u_id)

        if open_sess:
            status_text = f"In since {open_sess['in_time'][11:16]}"
            badge = "IN"
        elif att.get("status"):
            status_text = att["status"].upper()
            badge = att["status"].upper()
        else:
            status_text = "Not checked in"
            badge = "NOT_IN"

        roster.append({
            "user_id": u_id,
            "display_name": name,
            "role": role,
            "status": att.get("status", "pending"),
            "badge": badge,
            "status_text": status_text,
            "first_in_time": att.get("first_in_time"),
            "last_out_time": att.get("last_out_time"),
            "is_late": att.get("is_late", False),
            "late_by_minutes": att.get("late_by_minutes", 0),
        })

    return {"ok": True, "date": today_str, "roster": roster}


@router.get("/settings")
async def get_settings_endpoint(authorization: Optional[str] = Header(default=None)) -> dict:
    auth = _auth(authorization)
    client = tenant_client(auth.raw_jwt)
    res = client.table("attendance_settings").select("*").eq("branch_id", auth.branch_id).eq("is_active", True).limit(1).execute()
    if not res.data:
        return {
            "ok": True,
            "settings": {
                "branch_id": auth.branch_id,
                "shift_name": "Default Shift",
                "shift_start": "10:00",
                "shift_end": "20:00",
                "grace_period_minutes": 15,
                "half_day_threshold_minutes": 240,
                "auto_absent_cutoff": "14:00",
                "attendance_mode": "session",
                "self_checkin_enabled": False,
                "require_photo_on_checkin": False,
                "require_geofence": False,
                "geofence_lat": 19.0760,
                "geofence_lng": 72.8777,
                "geofence_radius_meters": 100,
                "week_off_days": [0],
            }
        }
    return {"ok": True, "settings": res.data[0]}


@router.put("/settings")
async def update_settings_endpoint(
    req: SettingsUpdateRequest, authorization: Optional[str] = Header(default=None)
) -> dict:
    auth = _auth(authorization)
    if auth.role not in ("owner", "manager"):
        raise HTTPException(status_code=403, detail="Only owner or manager can update attendance settings")

    client = tenant_client(auth.raw_jwt)
    payload = {
        "org_id": auth.org_id,
        "branch_id": auth.branch_id,
        "shift_name": req.shift_name,
        "shift_start": req.shift_start,
        "shift_end": req.shift_end,
        "grace_period_minutes": req.grace_period_minutes,
        "half_day_threshold_minutes": req.half_day_threshold_minutes,
        "auto_absent_cutoff": req.auto_absent_cutoff,
        "attendance_mode": req.attendance_mode,
        "self_checkin_enabled": req.self_checkin_enabled,
        "require_photo_on_checkin": req.require_photo_on_checkin,
        "require_geofence": req.require_geofence,
        "geofence_lat": req.geofence_lat,
        "geofence_lng": req.geofence_lng,
        "geofence_radius_meters": req.geofence_radius_meters,
        "week_off_days": req.week_off_days,
        "is_active": True,
    }

    existing = client.table("attendance_settings").select("id").eq("branch_id", auth.branch_id).execute()
    if existing.data:
        res = client.table("attendance_settings").update(payload).eq("id", existing.data[0]["id"]).execute()
    else:
        res = client.table("attendance_settings").insert(payload).execute()

    return {"ok": True, "settings": res.data[0]}


@router.get("/leave-types")
async def list_leave_types_endpoint(authorization: Optional[str] = Header(default=None)) -> dict:
    auth = _auth(authorization)
    client = tenant_client(auth.raw_jwt)
    res = client.table("leave_types").select("*").eq("org_id", auth.org_id).execute()
    if not res.data:
        return {
            "ok": True,
            "leave_types": [
                {"id": "lt_casual", "name": "Casual Leave", "is_paid": True, "max_days_per_year": 12},
                {"id": "lt_sick", "name": "Sick Leave", "is_paid": True, "max_days_per_year": 6},
            ]
        }
    return {"ok": True, "leave_types": res.data}


@router.get("/leave-requests")
async def list_leave_requests_endpoint(authorization: Optional[str] = Header(default=None)) -> dict:
    auth = _auth(authorization)
    client = tenant_client(auth.raw_jwt)
    res = client.table("leave_requests").select("*, users(display_name, full_name), leave_types(name)").eq("branch_id", auth.branch_id).order("created_at", desc=True).execute()
    return {"ok": True, "leave_requests": res.data or []}


@router.post("/leave-requests")
async def create_leave_request_endpoint(
    req: LeaveCreateRequest, authorization: Optional[str] = Header(default=None)
) -> dict:
    auth = _auth(authorization)
    client = tenant_client(auth.raw_jwt)

    payload = {
        "org_id": auth.org_id,
        "branch_id": auth.branch_id,
        "user_id": auth.user_id,
        "leave_type_id": req.leave_type_id,
        "start_date": req.start_date,
        "end_date": req.end_date,
        "reason": req.reason,
        "status": "pending"
    }

    res = client.table("leave_requests").insert(payload).execute()
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to create leave request")

    return {"ok": True, "request": res.data[0]}


@router.put("/leave-requests/{request_id}/status")
async def update_leave_status_endpoint(
    request_id: str, req: LeaveStatusUpdateRequest, authorization: Optional[str] = Header(default=None)
) -> dict:
    auth = _auth(authorization)
    if auth.role not in ("owner", "manager"):
        raise HTTPException(status_code=403, detail="Only owner or manager can approve or reject leave requests")

    if req.status not in ("approved", "rejected", "cancelled"):
        raise HTTPException(status_code=400, detail="Invalid leave status")

    client = tenant_client(auth.raw_jwt)
    res = client.table("leave_requests").update({
        "status": req.status,
        "approved_by": auth.user_id
    }).eq("id", request_id).execute()

    if not res.data:
        raise HTTPException(status_code=404, detail="Leave request not found or permission denied")

    leave_req = res.data[0]

    if req.status == "approved":
        try:
            start_d = date.fromisoformat(leave_req["start_date"])
            end_d = date.fromisoformat(leave_req["end_date"])
            curr = start_d
            while curr <= end_d:
                client.rpc("compute_daily_attendance_status", {
                    "p_user_id": leave_req["user_id"],
                    "p_branch_id": auth.branch_id,
                    "p_date": curr.isoformat()
                }).execute()
                curr += timedelta(days=1)
        except Exception as e:
            logger.error("Failed to recompute daily status on leave approval: %s", e)

    return {"ok": True, "request": leave_req}
