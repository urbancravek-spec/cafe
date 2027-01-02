"""Full-state sync endpoints: settings, catalog (categories/menu), tables, image uploads, and extended POS state."""
import uuid
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import settings
from ..db import get_db
from ..models import Category, DiningTable, MenuItem, Order, OrderStatus, Outlet, OutletState, Role, User
from ..security import Ctx, roles, tenant_ctx
from ..services.fcm import send_push_table_assigned
from ..services.hub import hub
from ..services.storage_svc import get_storage
from ..services.whatsapp import send_wa_table_assigned

router = APIRouter(tags=["sync"])
staff = roles(Role.OWNER, Role.CAFE_ADMIN, Role.CASHIER, Role.CAPTAIN)
manager = roles(Role.OWNER, Role.CAFE_ADMIN, Role.CASHIER)

ALLOWED_STATE_KEYS = {
    "operators", "modifierGroups", "customers", "shifts",
    "reservations", "waitlist", "discountRules", "stockLog",
    "tableStatuses", "inventoryStock",
}


class SettingsIn(BaseModel):
    name: str
    address: str = ""
    phone: str = ""
    gstin: str = ""
    fssai: str = ""
    upi_id: str = ""
    paper_width: Literal[58, 80] = 80
    default_gst_rate: float = Field(5, ge=0, le=28)
    ui_settings: dict[str, Any] = {}


@router.get("/settings")
def get_settings(ctx: Ctx = Depends(tenant_ctx), db: Session = Depends(get_db)):
    o = db.get(Outlet, ctx.outlet_id)
    return {
        "name": o.name, "slug": o.slug, "address": o.address, "phone": o.phone,
        "gstin": o.gstin, "fssai": o.fssai, "upi_id": o.upi_id,
        "paper_width": o.paper_width, "default_gst_rate": float(o.default_gst_rate),
        "ui_settings": o.ui_settings or {},
    }


@router.put("/settings")
async def update_settings(p: SettingsIn, ctx: Ctx = Depends(roles(Role.OWNER, Role.CAFE_ADMIN)), db: Session = Depends(get_db)):
    o = db.get(Outlet, ctx.outlet_id)
    o.name, o.address, o.phone = p.name, p.address, p.phone
    o.gstin, o.fssai, o.upi_id = p.gstin, p.fssai, p.upi_id
    o.paper_width, o.default_gst_rate = p.paper_width, p.default_gst_rate
    o.ui_settings = p.ui_settings
    db.commit()
    await hub.emit(ctx.outlet_id, "state.updated", {"key": "settings"})
    return {"ok": True}


@router.post("/upload")
async def upload_image(file: UploadFile = File(...), ctx: Ctx = Depends(manager)):
    import base64

    ext = Path(file.filename or "").suffix.lower()
    if ext not in (".jpg", ".jpeg", ".png", ".webp"):
        raise HTTPException(422, "Only .jpg, .png, or .webp images are supported")
    data = await file.read()
    if len(data) > 5_000_000:
        raise HTTPException(413, "Image must be under 5 MB")
    mime = file.content_type or ("image/png" if ext == ".png" else "image/webp" if ext == ".webp" else "image/jpeg")
    key = f"{ctx.outlet_id}/{uuid.uuid4()}{ext}"
    try:
        storage = get_storage()
        if storage.__class__.__name__ != "LocalDiskStorage":
            stored = storage.upload_file(key, data, mime)
            return {"url": stored.url, "storage_provider": stored.storage_provider, "object_key": stored.object_key}
    except Exception:
        pass
    # Safe persistent fallback (works on ephemeral Render Free Tier & syncs to both Web + Android APK)
    b64 = base64.b64encode(data).decode("ascii")
    return {"url": f"data:{mime};base64,{b64}", "storage_provider": "inline", "object_key": key}


class CatSync(BaseModel):
    name: str
    color: str = "#6366f1"
    sort: int = 0


class ItemSync(BaseModel):
    category_name: str
    name: str
    description: str = ""
    shortcode: str = Field(min_length=1, max_length=10)
    is_veg: bool = True
    price: float = Field(ge=0)
    tax_rate: float | None = None
    variants: list[dict] = []
    addons: list[dict] = []
    image_url: str = ""
    available: bool = True


class CatalogSyncIn(BaseModel):
    categories: list[CatSync]
    items: list[ItemSync]


@router.put("/menu/sync")
async def sync_catalog(p: CatalogSyncIn, ctx: Ctx = Depends(manager), db: Session = Depends(get_db)):
    oid = ctx.outlet_id
    existing_cats = {c.name.lower(): c for c in db.scalars(select(Category).where(Category.outlet_id == oid))}
    for idx, c in enumerate(p.categories):
        row = existing_cats.get(c.name.lower())
        if not row:
            row = Category(outlet_id=oid, name=c.name, color=c.color, sort=c.sort or idx)
            db.add(row)
            db.flush()
            existing_cats[c.name.lower()] = row
        else:
            row.color, row.sort = c.color, c.sort or idx

    existing_items = {m.shortcode: m for m in db.scalars(select(MenuItem).where(MenuItem.outlet_id == oid))}
    used_codes = set()
    for idx, it in enumerate(p.items):
        base = "".join(ch for ch in it.shortcode.upper() if ch.isalnum())[:3].ljust(3, "X")
        code = base
        attempt = 0
        while code in used_codes:
            attempt += 1
            suffix = str(attempt)
            code = f"{base[:max(1, 3 - len(suffix))]}{suffix}"[:3]
            if attempt > 99:
                code = f"{(idx + attempt) % 1000:03d}"
                if code not in used_codes:
                    break
        used_codes.add(code)
        cat = existing_cats.get(it.category_name.lower())
        if not cat:
            cat = Category(outlet_id=oid, name=it.category_name or "General")
            db.add(cat)
            db.flush()
            existing_cats[cat.name.lower()] = cat
        row = existing_items.get(code)
        if not row:
            row = MenuItem(outlet_id=oid, category_id=cat.id, shortcode=code, name=it.name, price=it.price)
            db.add(row)
        row.category_id, row.name, row.description, row.is_veg = cat.id, it.name, it.description, it.is_veg
        row.price, row.tax_rate = it.price, it.tax_rate
        row.variants, row.addons = it.variants, it.addons
        row.image_url, row.available = it.image_url, it.available
    # Mark removed POS items unavailable so they don't stay live on Storefront/WhatsApp
    for old_code, old_row in existing_items.items():
        if old_code not in used_codes:
            old_row.available = False
    db.commit()
    await hub.emit(ctx.outlet_id, "state.updated", {"key": "menu"})
    return {"ok": True, "items": len(p.items)}


class TableSync(BaseModel):
    label: str
    section: str = "Main"
    seats: int = 4
    x: int = 0
    y: int = 0


@router.put("/tables/sync")
async def sync_tables(tables: list[TableSync], ctx: Ctx = Depends(staff), db: Session = Depends(get_db)):
    oid = ctx.outlet_id
    rows = list(db.scalars(select(DiningTable).where(DiningTable.outlet_id == oid)))
    existing_by_norm: dict[str, DiningTable] = {}
    for r in rows:
        num = r.label.strip().lstrip("Tt").strip()
        key = f"T{num}" if num.isdigit() else r.label.strip().upper()
        # Prefer canonical T-prefixed row if both exist
        if key not in existing_by_norm or r.label.upper().startswith("T"):
            existing_by_norm[key] = r
    for t in tables:
        num = t.label.strip().lstrip("Tt").strip()
        norm_label = f"T{num}" if num.isdigit() else t.label.strip().upper()[:20]
        row = existing_by_norm.get(norm_label)
        if not row:
            row = DiningTable(outlet_id=oid, label=norm_label)
            db.add(row)
            existing_by_norm[norm_label] = row
        row.section, row.seats, row.x, row.y = t.section, t.seats, t.x, t.y
    db.commit()
    await hub.emit(ctx.outlet_id, "state.updated", {"key": "tables"})
    return {"ok": True}


@router.get("/state")
def get_all_state(ctx: Ctx = Depends(tenant_ctx), db: Session = Depends(get_db)):
    rows = db.scalars(select(OutletState).where(OutletState.outlet_id == ctx.outlet_id))
    out: dict[str, Any] = {r.key: r.data for r in rows}

    # Build a single unified cloud customer list (saved POS customers + registered app customers + order customers)
    saved_customers = out.get("customers") if isinstance(out.get("customers"), list) else []
    merged_customers: list[dict[str, Any]] = [dict(c) for c in saved_customers if isinstance(c, dict)]
    seen_emails = {str(c.get("email") or "").strip().lower() for c in merged_customers if c.get("email")}
    seen_phones = {"".join(ch for ch in str(c.get("phone") or "") if ch.isdigit())[-10:] for c in merged_customers if c.get("phone")}
    seen_phones.discard("")
    seen_names = {str(c.get("name") or "").strip().lower() for c in merged_customers if c.get("name")}

    # Add registered mobile/web customers for this outlet
    app_users = db.scalars(
        select(User).where(User.outlet_id == ctx.outlet_id, User.role == Role.CUSTOMER, User.active)
    ).all()
    for u in app_users:
        em = (u.email or "").strip().lower()
        ph = "".join(ch for ch in (u.phone or "") if ch.isdigit())[-10:]
        nm = (u.name or "").strip().lower()
        if (em and em in seen_emails) or (ph and ph in seen_phones) or (not em and not ph and nm in seen_names):
            continue
        if em:
            seen_emails.add(em)
        if ph:
            seen_phones.add(ph)
        if nm:
            seen_names.add(nm)
        merged_customers.append({
            "id": f"user-{u.id}",
            "name": u.name,
            "phone": u.phone or "",
            "email": u.email or "",
            "serviceNotes": "App customer",
            "orderCount": 0,
            "totalOrdersCount": 0,
            "netPaidCents": 0,
            "totalSpendCents": 0,
            "lastVisit": None,
            "lastVisitAt": None,
            "createdAt": u.created_at.isoformat() if u.created_at else None,
        })

    # Add customers who placed phone/web orders with a phone number (aggregating repeat orders)
    order_rows = db.scalars(
        select(Order)
        .where(Order.outlet_id == ctx.outlet_id, Order.customer_name != "")
        .order_by(Order.created_at.desc())
        .limit(300)
    ).all()
    by_phone_ref: dict[str, dict[str, Any]] = {}
    for c in merged_customers:
        cph = "".join(ch for ch in str(c.get("phone") or "") if ch.isdigit())[-10:]
        if cph:
            by_phone_ref[cph] = c
    for o in order_rows:
        ph_raw = (o.customer_phone or "").strip()
        ph = "".join(ch for ch in ph_raw if ch.isdigit())[-10:]
        nm_raw = (o.customer_name or "").strip()
        nm = nm_raw.lower()
        if not nm_raw or nm in ("walk-in guest", "guest customer", "online guest"):
            continue
        order_cents = int(round(float(o.total or 0) * 100)) if o.status not in (OrderStatus.CANCELLED, OrderStatus.REJECTED) else 0
        if ph and ph in by_phone_ref:
            rec = by_phone_ref[ph]
            if str(rec.get("id", "")).startswith(("ord-cust-", "user-")):
                rec["orderCount"] = int(rec.get("orderCount") or 0) + 1
                rec["totalOrdersCount"] = int(rec.get("totalOrdersCount") or 0) + 1
                rec["netPaidCents"] = int(rec.get("netPaidCents") or 0) + order_cents
                rec["totalSpendCents"] = int(rec.get("totalSpendCents") or 0) + order_cents
                if not rec.get("lastVisit") and o.created_at:
                    rec["lastVisit"] = o.created_at.isoformat()
                    rec["lastVisitAt"] = o.created_at.isoformat()
            continue
        if not ph and nm in seen_names:
            continue
        if ph:
            seen_phones.add(ph)
        seen_names.add(nm)
        rec = {
            "id": f"ord-cust-{ph or o.id}",
            "name": nm_raw,
            "phone": ph_raw,
            "email": "",
            "serviceNotes": "Online order customer",
            "orderCount": 1,
            "totalOrdersCount": 1,
            "netPaidCents": order_cents,
            "totalSpendCents": order_cents,
            "lastVisit": o.created_at.isoformat() if o.created_at else None,
            "lastVisitAt": o.created_at.isoformat() if o.created_at else None,
            "createdAt": o.created_at.isoformat() if o.created_at else None,
        }
        merged_customers.append(rec)
        if ph:
            by_phone_ref[ph] = rec

    out["customers"] = merged_customers
    return out


class StateIn(BaseModel):
    data: Any


def _resolve_table_label(db: Session, outlet_id, table_id: str, fallback_label: str = "") -> str:
    if fallback_label and fallback_label.strip():
        return fallback_label.strip()
    try:
        tid = uuid.UUID(str(table_id))
        t = db.scalar(select(DiningTable).where(DiningTable.id == tid, DiningTable.outlet_id == outlet_id))
        if t:
            return f"{t.label} ({t.section})" if t.section else t.label
    except (ValueError, TypeError):
        pass
    import re
    m = re.search(r"(\d+)$", str(table_id))
    return f"T{m.group(1)}" if m else str(table_id)


@router.put("/state/{key}")
async def put_state(key: str, p: StateIn, ctx: Ctx = Depends(staff), db: Session = Depends(get_db)):
    if key not in ALLOWED_STATE_KEYS:
        raise HTTPException(422, f"Unsupported state key: {key}")
    row = db.scalar(select(OutletState).where(OutletState.outlet_id == ctx.outlet_id, OutletState.key == key))
    prev_data = row.data if row else None
    if not row:
        row = OutletState(outlet_id=ctx.outlet_id, key=key, data=p.data)
        db.add(row)
    else:
        row.data = p.data
    db.commit()
    await hub.emit(ctx.outlet_id, "state.updated", {"key": key})

    # Notify customers on WhatsApp whenever POS assigns/changes a table on their reservation
    if key == "reservations" and isinstance(p.data, list):
        prev_by_id = {
            str(r.get("id")): r
            for r in (prev_data if isinstance(prev_data, list) else [])
            if isinstance(r, dict) and r.get("id")
        }
        for r in p.data:
            if not isinstance(r, dict):
                continue
            new_tid = r.get("tableId")
            if not new_tid or r.get("status") in ("cancelled", "no_show"):
                continue
            prev_r = prev_by_id.get(str(r.get("id")))
            prev_tid = prev_r.get("tableId") if prev_r else None
            phone = str(r.get("phone") or "").strip()
            if phone and str(new_tid) != str(prev_tid or ""):
                label = _resolve_table_label(db, ctx.outlet_id, str(new_tid), str(r.get("tableLabel") or ""))
                await send_wa_table_assigned(
                    db,
                    ctx.outlet_id,
                    phone=phone,
                    guest_name=str(r.get("guestName") or ""),
                    table_label=label,
                    date_iso=str(r.get("date") or ""),
                    time_val=str(r.get("time") or ""),
                    party_size=int(r["partySize"]) if r.get("partySize") else None,
                    reservation_id=str(r.get("id") or ""),
                )
                await send_push_table_assigned(
                    db,
                    ctx.outlet_id,
                    phone=phone,
                    guest_name=str(r.get("guestName") or ""),
                    table_label=label,
                    date_iso=str(r.get("date") or ""),
                    time_val=str(r.get("time") or ""),
                )
    return {"ok": True}
