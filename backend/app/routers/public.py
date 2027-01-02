import hashlib
import hmac
import math
import uuid

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import settings
from ..db import get_db
from ..models import (DiningTable, Kot, MenuItem, Order, OrderItem, OrderStatus, OrderType, Outlet,
                      SubStatus)
from ..security import Ctx, current_ctx, decode_token
from ..services.gst import compute_totals
from ..services.hub import hub
from ..services.identity import find_user_by_phone, normalize_e164, phone_tail10

router = APIRouter(prefix="/public", tags=["public"])


def _outlet(db, slug) -> Outlet:
    resolved = "urban-crave" if (slug or "").strip().lower() == "cafe-wheat" else slug
    o = db.scalar(select(Outlet).where(Outlet.slug == resolved))
    if not o or o.subscription_status in (SubStatus.SUSPENDED, SubStatus.EXPIRED):
        raise HTTPException(404, "Cafe not available")
    return o


class CartLine(BaseModel):
    menu_item_id: uuid.UUID
    qty: int = Field(gt=0, le=50)
    variant: str = ""
    addons: list[str] = []


def _delivery_config(o: Outlet) -> dict:
    ui = o.ui_settings or {}
    lat = ui.get("delivery_lat")
    lng = ui.get("delivery_lng")
    try:
        lat_f = float(lat) if lat is not None and str(lat).strip() != "" else None
        lng_f = float(lng) if lng is not None and str(lng).strip() != "" else None
    except (TypeError, ValueError):
        lat_f, lng_f = None, None
    try:
        radius = float(ui.get("delivery_radius_km", 10))
    except (TypeError, ValueError):
        radius = 10.0
    radius = max(0.5, min(100.0, radius))
    require_loc = ui.get("require_location_for_delivery", True) is not False
    try:
        delivery_charge = max(0.0, float(ui.get("delivery_charge", 0)))
    except (TypeError, ValueError):
        delivery_charge = 0.0
    try:
        delivery_base_km = max(0.0, min(100.0, float(ui.get("delivery_base_km", 0))))
    except (TypeError, ValueError):
        delivery_base_km = 0.0
    try:
        delivery_per_km_charge = max(0.0, min(500.0, float(ui.get("delivery_per_km_charge", 0))))
    except (TypeError, ValueError):
        delivery_per_km_charge = 0.0
    try:
        extra_charge = max(0.0, float(ui.get("extra_charge", 0)))
    except (TypeError, ValueError):
        extra_charge = 0.0
    try:
        free_above = max(0.0, float(ui.get("free_delivery_above", 0)))
    except (TypeError, ValueError):
        free_above = 0.0
    extra_label = str(ui.get("extra_charge_label") or "Packaging & Handling").strip()[:60]
    allow_cod = ui.get("allow_cod", True) is not False
    return {
        "lat": lat_f,
        "lng": lng_f,
        "radius_km": radius,
        "require_location": require_loc,
        "delivery_charge": delivery_charge,
        "delivery_base_km": delivery_base_km,
        "delivery_per_km_charge": delivery_per_km_charge,
        "extra_charge": extra_charge,
        "extra_charge_label": extra_label,
        "free_delivery_above": free_above,
        "allow_cod": allow_cod,
    }


def _compute_delivery_fee(dcfg: dict, subtotal: float, dist_km: float | None) -> float:
    """Calculate flat or km-wise incremental delivery fee: base up to base_km + per_km * ceil(extra km)."""
    free_above = float(dcfg.get("free_delivery_above") or 0)
    if free_above > 0 and subtotal >= free_above:
        return 0.0
    base = max(0.0, float(dcfg.get("delivery_charge") or 0))
    per_km = max(0.0, float(dcfg.get("delivery_per_km_charge") or 0))
    base_km = max(0.0, float(dcfg.get("delivery_base_km") or 0))
    if dist_km is not None and per_km > 0:
        extra_km = max(0, math.ceil(dist_km - base_km))
        return round(base + extra_km * per_km, 2)
    return round(base, 2)


def _haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(max(0.0, min(1.0, a))))


class PublicOrderIn(BaseModel):
    customer_name: str = Field(min_length=1, max_length=100)
    customer_phone: str = Field(default="", max_length=20)
    table_label: str | None = None
    source: str = "WEB"
    lines: list[CartLine] = Field(min_length=1, max_length=60)
    pay_online: bool = False
    payment_method: str = "UPI"  # "UPI" | "COD" | "DINE_IN"
    upi_ref: str = ""
    customer_lat: float | None = Field(default=None, ge=-90, le=90)
    customer_lng: float | None = Field(default=None, ge=-180, le=180)
    delivery_address: str = ""


def announce(
    o: Order,
    table: str | None,
    payment_method: str = "UPI",
    delivery_address: str = "",
    upi_ref: str = "",
) -> dict:
    return {
        "id": str(o.id),
        "customer_name": o.customer_name,
        "customer_phone": o.customer_phone,
        "total": float(o.total),
        "source": o.source,
        "table": table,
        "payment_method": payment_method,
        "delivery_address": delivery_address,
        "upi_ref": upi_ref,
        "prepaid": bool(o.payments) or payment_method == "UPI",
        "items": [{"name": i.name, "qty": i.qty} for i in o.items],
    }


@router.get("/{slug}/menu")
def menu(slug: str, db: Session = Depends(get_db)):
    o = _outlet(db, slug)
    from .menu import row
    from ..models import Category
    cats = db.scalars(select(Category).where(Category.outlet_id == o.id).order_by(Category.sort))
    items = db.scalars(select(MenuItem).where(MenuItem.outlet_id == o.id, MenuItem.available))
    return {"outlet": {"name": o.name, "address": o.address, "phone": o.phone, "upi_id": o.upi_id or "", "fssai": o.fssai or "13625008000330", "gstin": o.gstin or "", "delivery": _delivery_config(o)},
            "categories": [row(c, "id", "name", "color") for c in cats],
            "items": [row(i, "id", "category_id", "name", "description", "is_veg", "variants", "addons", "image_url") | {"price": float(i.price)}
                      for i in items]}


@router.post("/{slug}/orders")
async def place_order(slug: str, p: PublicOrderIn, request: Request, db: Session = Depends(get_db)):
    outlet = _outlet(db, slug)
    customer_user_id: uuid.UUID | None = None
    auth_hdr = request.headers.get("authorization") or ""
    if auth_hdr.lower().startswith("bearer "):
        try:
            tok_data = decode_token(auth_hdr.split(" ", 1)[1].strip())
            if tok_data.get("sub"):
                customer_user_id = uuid.UUID(tok_data["sub"])
        except Exception:
            customer_user_id = None
    table = None
    dist_km: float | None = None
    if p.table_label:
        raw_lbl = p.table_label.strip()
        num_part = raw_lbl.lstrip("Tt").strip()
        candidates = list({raw_lbl, raw_lbl.upper(), num_part, f"T{num_part}"})
        table = db.scalar(
            select(DiningTable).where(
                DiningTable.outlet_id == outlet.id,
                DiningTable.label.in_(candidates),
            )
        )
        if not table:
            # Auto-create table record if QR was printed for a newly added table
            table = DiningTable(
                outlet_id=outlet.id,
                label=f"T{num_part}" if num_part.isdigit() else raw_lbl.upper()[:16],
                section="Main Hall",
                seats=4,
            )
            db.add(table)
            db.flush()
    else:
        import re
        if not re.fullmatch(r"\+?\d{10,13}", p.customer_phone.strip()):
            raise HTTPException(422, "Enter a valid 10-digit mobile number for delivery orders.")
        # Enforce delivery location & configurable radius for online orders
        dcfg = _delivery_config(outlet)
        if dcfg["require_location"] and (p.customer_lat is None or p.customer_lng is None):
            raise HTTPException(422, "Please share your delivery location to place an order.")
        if dcfg["lat"] is not None and dcfg["lng"] is not None and p.customer_lat is not None and p.customer_lng is not None:
            dist_km = _haversine_km(dcfg["lat"], dcfg["lng"], p.customer_lat, p.customer_lng)
            if dist_km > dcfg["radius_km"]:
                raise HTTPException(
                    422,
                    f"Outside delivery range: you are {dist_km:.1f} km away, and {outlet.name} delivers within {dcfg['radius_km']:g} km.",
                )
    ids = {l.menu_item_id for l in p.lines}
    menu = {m.id: m for m in db.scalars(select(MenuItem).where(
        MenuItem.outlet_id == outlet.id, MenuItem.id.in_(ids), MenuItem.available))}

    # Table QR Dine-In Running Tab: append to existing open table order if one exists
    existing_tab = None
    if table:
        from sqlalchemy.orm import selectinload
        existing_tab = db.scalar(
            select(Order)
            .options(selectinload(Order.items))
            .where(
                Order.outlet_id == outlet.id,
                Order.table_id == table.id,
                Order.status.in_([OrderStatus.PENDING_ACCEPT, OrderStatus.RUNNING]),
            )
            .order_by(Order.created_at.desc())
        )

    is_running_tab = existing_tab is not None
    if existing_tab:
        order = existing_tab
        oid = order.id
        order.status = OrderStatus.PENDING_ACCEPT
        if p.customer_name and not order.customer_name:
            order.customer_name = p.customer_name
        if p.customer_phone and not order.customer_phone:
            order.customer_phone = p.customer_phone
    else:
        oid = uuid.uuid4()
        order = Order(id=oid, outlet_id=outlet.id, table_id=table.id if table else None,
                      order_type=OrderType.DINE_IN if table else OrderType.ONLINE,
                      source="WHATSAPP" if p.source == "WHATSAPP" else "WEB",
                      status=OrderStatus.PENDING_ACCEPT, customer_name=p.customer_name,
                      customer_phone=p.customer_phone, created_by=customer_user_id)

    new_items_added: list[OrderItem] = []
    for l in p.lines:
        m = menu.get(l.menu_item_id)
        if not m:
            raise HTTPException(422, "Item unavailable")
        price = float(m.price)
        if m.variants:  # variant required when defined; price from SERVER data only
            v = next((v for v in m.variants if v["name"] == l.variant), None)
            if not v:
                raise HTTPException(422, f"Choose a variant for {m.name}")
            price = float(v["price"])
        picked = [a for a in m.addons if a["name"] in l.addons]
        price += sum(float(a["price"]) for a in picked)
        rate = float(m.tax_rate if m.tax_rate is not None else outlet.default_gst_rate)
        oi = OrderItem(id=uuid.uuid4(), outlet_id=outlet.id, menu_item_id=m.id, name=m.name,
                       variant=l.variant, addons=[a["name"] for a in picked], qty=l.qty,
                       unit_price=price, tax_rate=rate)
        order.items.append(oi)
        new_items_added.append(oi)
    t = compute_totals(
        [{"qty": i.qty, "unit_price": i.unit_price, "tax_rate": i.tax_rate, "is_void": i.is_void} for i in order.items],
        order.discount_type or "FLAT",
        float(order.discount_value or 0),
    )
    dcfg = _delivery_config(outlet)
    delivery_fee = 0.0
    extra_fee = 0.0
    if not table:
        if p.payment_method.upper() == "COD" and not dcfg["allow_cod"]:
            raise HTTPException(422, f"{outlet.name} is not accepting Cash on Delivery right now.")
        delivery_fee = _compute_delivery_fee(dcfg, float(t["subtotal"]), dist_km)
        extra_fee = dcfg["extra_charge"]
    order.subtotal = t["subtotal"]
    order.tax_amount = t["tax_amount"]
    order.total = round(float(t["total"]) + delivery_fee + extra_fee, 2)
    pay_method = (
        "DINE_IN"
        if table
        else ("COD" if p.payment_method.upper() == "COD" else "UPI")
    )
    order.payment_method = pay_method
    order.delivery_address = p.delivery_address.strip()[:400]
    order.upi_ref = p.upi_ref.strip()[:100]
    resp = {
        "order_id": str(oid),
        "total": float(order.total),
        "delivery_charge": delivery_fee,
        "extra_charge": extra_fee,
        "payment_method": pay_method,
        "upi_id": outlet.upi_id or "",
        "running_tab": is_running_tab,
    }
    if p.pay_online and pay_method == "UPI" and settings.razorpay_key_id:
        async with httpx.AsyncClient(timeout=15) as c:
            r = await c.post("https://api.razorpay.com/v1/orders",
                             auth=(settings.razorpay_key_id, settings.razorpay_key_secret),
                             json={"amount": int(round(float(order.total) * 100)), "currency": "INR", "receipt": str(oid)[:30]})
        if r.status_code >= 400:
            raise HTTPException(502, "Payment gateway error")
        order.razorpay_order_id = r.json()["id"]
        resp |= {"razorpay_order_id": order.razorpay_order_id, "razorpay_key": settings.razorpay_key_id}
    if not is_running_tab:
        db.add(order)
    db.commit()
    if not order.razorpay_order_id:  # Direct UPI & COD orders are announced immediately to Cashier
        await hub.emit(
            outlet.id,
            "order.new",
            announce(order, table.label if table else None, pay_method, p.delivery_address.strip(), p.upi_ref.strip()),
        )
    return resp


def _latest_kot_statuses(db: Session, order_ids: list[uuid.UUID]) -> dict[uuid.UUID, str]:
    if not order_ids:
        return {}
    kots = db.scalars(
        select(Kot).where(Kot.order_id.in_(order_ids)).order_by(Kot.printed_at.desc())
    ).all()
    out: dict[uuid.UUID, str] = {}
    for k in kots:
        if k.order_id not in out:
            out[k.order_id] = k.status
    return out


class CustomerProfileIn(BaseModel):
    default_phone: str = Field(default="", max_length=25)
    addresses: list[dict] = Field(default_factory=list, max_length=20)


@router.get("/me/profile")
def get_customer_profile(ctx: Ctx = Depends(current_ctx)):
    """Fetch signed-in customer's saved phone & addresses across Web and Android APK."""
    pdata = ctx.user.profile_data if isinstance(ctx.user.profile_data, dict) else {}
    return {
        "default_phone": str(pdata.get("default_phone") or ctx.user.phone or ""),
        "addresses": pdata.get("addresses") if isinstance(pdata.get("addresses"), list) else [],
    }


@router.put("/me/profile")
def update_customer_profile(p: CustomerProfileIn, ctx: Ctx = Depends(current_ctx), db: Session = Depends(get_db)):
    """Persist signed-in customer's saved phone & addresses to Postgres."""
    from ..models import User
    u = db.get(User, ctx.user.id)
    if not u:
        raise HTTPException(404, "User not found")
    raw_phone = p.default_phone.strip()[:25]
    existing_pdata = dict(u.profile_data) if isinstance(u.profile_data, dict) else {}
    existing_pdata["default_phone"] = raw_phone
    existing_pdata["addresses"] = p.addresses[:20]
    u.profile_data = existing_pdata
    norm = normalize_e164(raw_phone)
    if norm and not u.phone:
        other = find_user_by_phone(db, norm, include_profile_fallback=False)
        if not other:
            u.phone = norm
    db.commit()
    return u.profile_data


@router.get("/{slug}/my-orders")
def customer_my_orders(slug: str, ctx: Ctx = Depends(current_ctx), db: Session = Depends(get_db)):
    """Fetch all previous orders for the signed-in customer at this cafe (survives logout/login & device switch)."""
    from sqlalchemy import func, or_
    from sqlalchemy.orm import selectinload

    outlet = _outlet(db, slug)
    conds = [Order.created_by == ctx.user.id]
    pdata = ctx.user.profile_data if isinstance(ctx.user.profile_data, dict) else {}
    phone_tails = {
        t for t in (phone_tail10(ctx.user.phone), phone_tail10(str(pdata.get("default_phone") or ""))) if t
    }
    for tail in phone_tails:
        conds.append(Order.customer_phone.like(f"%{tail}"))
    rows = db.scalars(
        select(Order)
        .options(selectinload(Order.items), selectinload(Order.table))
        .where(Order.outlet_id == outlet.id, or_(*conds))
        .order_by(Order.created_at.desc())
        .limit(50)
    ).all()
    kot_map = _latest_kot_statuses(db, [o.id for o in rows])
    return [
        {
            "id": str(o.id),
            "cafe_name": outlet.name,
            "status": o.status.value if hasattr(o.status, "value") else str(o.status),
            "kot_status": kot_map.get(o.id),
            "payment_method": getattr(o, "payment_method", "") or "COD",
            "table_label": o.table.label if getattr(o, "table", None) else None,
            "total": float(o.total),
            "created_at": o.created_at.isoformat() if o.created_at else None,
            "items": [{"name": i.name, "qty": i.qty, "price": float(i.unit_price)} for i in o.items if not i.is_void],
        }
        for o in rows
    ]


@router.get("/{slug}/orders/by-phone")
def customer_orders_by_phone(slug: str, phone: str, db: Session = Depends(get_db)):
    """Fetch recent online orders for a customer phone number at this cafe."""
    from sqlalchemy.orm import selectinload

    outlet = _outlet(db, slug)
    cleaned = "".join(ch for ch in phone if ch.isdigit() or ch == "+")
    if len(cleaned) < 10:
        return []
    tail = cleaned[-10:]
    rows = db.scalars(
        select(Order)
        .options(selectinload(Order.items), selectinload(Order.table))
        .where(Order.outlet_id == outlet.id, Order.customer_phone.like(f"%{tail}"))
        .order_by(Order.created_at.desc())
        .limit(30)
    ).all()
    kot_map = _latest_kot_statuses(db, [o.id for o in rows])
    return [
        {
            "id": str(o.id),
            "cafe_name": outlet.name,
            "status": o.status.value if hasattr(o.status, "value") else str(o.status),
            "kot_status": kot_map.get(o.id),
            "table_label": o.table.label if getattr(o, "table", None) else None,
            "total": float(o.total),
            "created_at": o.created_at.isoformat() if o.created_at else None,
            "items": [{"name": i.name, "qty": i.qty, "price": float(i.unit_price)} for i in o.items if not i.is_void],
        }
        for o in rows
    ]


@router.get("/{slug}/orders/{order_id}")
def customer_order_status(slug: str, order_id: uuid.UUID, db: Session = Depends(get_db)):
    """Fetch live status & kitchen progress for a single customer/table order."""
    from sqlalchemy.orm import selectinload

    outlet = _outlet(db, slug)
    o = db.scalar(
        select(Order)
        .options(selectinload(Order.items), selectinload(Order.table))
        .where(Order.id == order_id, Order.outlet_id == outlet.id)
    )
    if not o:
        raise HTTPException(404, "Order not found")
    kot_map = _latest_kot_statuses(db, [o.id])
    return {
        "id": str(o.id),
        "cafe_name": outlet.name,
        "status": o.status.value if hasattr(o.status, "value") else str(o.status),
        "kot_status": kot_map.get(o.id),
        "table_label": o.table.label if getattr(o, "table", None) else None,
        "total": float(o.total),
        "created_at": o.created_at.isoformat() if o.created_at else None,
        "items": [{"name": i.name, "qty": i.qty, "price": float(i.unit_price)} for i in o.items if not i.is_void],
    }


@router.post("/razorpay/webhook")
async def razorpay_webhook(request: Request, db: Session = Depends(get_db)):
    """Configure in Razorpay dashboard: events payment.captured. Marks order as prepaid via UPI."""
    raw = await request.body()
    want = hmac.new(settings.razorpay_webhook_secret.encode(), raw, hashlib.sha256).hexdigest()
    if not settings.razorpay_webhook_secret or not hmac.compare_digest(request.headers.get("x-razorpay-signature", ""), want):
        raise HTTPException(400, "Bad signature")
    body = await request.json()
    if body.get("event") == "payment.captured":
        pay = body["payload"]["payment"]["entity"]
        o = db.scalar(select(Order).where(Order.razorpay_order_id == pay["order_id"]))
        if o and not o.payments and abs(pay["amount"] / 100 - float(o.total)) < 0.01:
            o.payments = [{"mode": "UPI", "amount": float(o.total), "ref": pay["id"]}]
            db.commit()
            t = db.get(DiningTable, o.table_id) if o.table_id else None
            await hub.emit(
                o.outlet_id,
                "order.new",
                announce(o, t.label if t else None, o.payment_method or "UPI", o.delivery_address or "", o.upi_ref or ""),
            )
    return {"ok": True}
