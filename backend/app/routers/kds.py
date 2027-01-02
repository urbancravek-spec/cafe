"""Kitchen Display System (KDS) endpoints: live KOT status progression & instant out-of-stock toggle."""
import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from ..db import get_db
from ..models import DiningTable, Kot, MenuItem, Order, OrderStatus, Role
from ..security import Ctx, roles
from ..services.fcm import send_push_order_update
from ..services.hub import hub
from ..services.whatsapp import send_wa_order_ready

router = APIRouter(prefix="/kds", tags=["kds"])
kitchen_or_owner = roles(Role.OWNER, Role.KITCHEN, Role.CASHIER)


@router.get("/kots")
def list_active_kots(ctx: Ctx = Depends(kitchen_or_owner), db: Session = Depends(get_db)):
    kots = db.scalars(
        select(Kot)
        .where(Kot.outlet_id == ctx.outlet_id, Kot.status != "SERVED")
        .order_by(Kot.printed_at.asc())
        .limit(100)
    ).all()
    if not kots:
        return []
    order_ids = {k.order_id for k in kots}
    orders = {
        o.id: o
        for o in db.scalars(select(Order).options(selectinload(Order.items)).where(Order.id.in_(order_ids)))
    }
    tables = {
        t.id: t.label for t in db.scalars(select(DiningTable).where(DiningTable.outlet_id == ctx.outlet_id))
    }
    out = []
    for k in kots:
        o = orders.get(k.order_id)
        if not o or o.status in (OrderStatus.CANCELLED, OrderStatus.REJECTED, OrderStatus.PAID):
            continue
        items = [i for i in o.items if i.kot_id == k.id and not i.is_void]
        if not items:
            continue
        out.append({
            "id": str(k.id),
            "kot_no": k.kot_no,
            "order_id": str(o.id),
            "bill_no": o.bill_no,
            "order_type": o.order_type.value,
            "table_label": tables.get(o.table_id) if o.table_id else None,
            "status": k.status,
            "printed_at": k.printed_at,
            "items": [
                {"id": str(i.id), "name": i.name, "variant": i.variant, "addons": i.addons, "qty": i.qty}
                for i in items
            ],
        })
    return out


class KotStatusIn(BaseModel):
    status: Literal["PENDING", "PREPARING", "READY", "SERVED"]


@router.post("/kots/{kot_id}/status")
async def update_kot_status(
    kot_id: uuid.UUID,
    p: KotStatusIn,
    ctx: Ctx = Depends(kitchen_or_owner),
    db: Session = Depends(get_db),
):
    kot = db.scalar(select(Kot).where(Kot.id == kot_id, Kot.outlet_id == ctx.outlet_id))
    if not kot:
        raise HTTPException(404, "KOT not found")
    prev_status = kot.status
    kot.status = p.status
    o = db.get(Order, kot.order_id)
    table = db.get(DiningTable, o.table_id) if o and o.table_id else None
    db.commit()
    payload = {
        "kot_id": str(kot.id),
        "kot_no": kot.kot_no,
        "order_id": str(kot.order_id),
        "bill_no": o.bill_no if o else "",
        "order_type": o.order_type.value if o else "DINE_IN",
        "table_label": table.label if table else None,
        "status": kot.status,
    }
    await hub.emit(ctx.outlet_id, "kds.updated", payload)
    if p.status == "READY" and prev_status != "READY" and o and o.status not in (OrderStatus.CANCELLED, OrderStatus.REJECTED):
        await hub.emit(ctx.outlet_id, "kds.ready", payload)
        if o.customer_phone:
            await send_wa_order_ready(db, o)
        await send_push_order_update(
            db, o,
            title=f"Order Ready! (#{str(o.id)[:8].upper()}) 🔥",
            body="Your freshly prepared Urban Crave order is ready!",
        )
    return payload


class ToggleStockIn(BaseModel):
    available: bool


@router.post("/items/{item_id}/stock")
async def toggle_item_stock(
    item_id: uuid.UUID,
    p: ToggleStockIn,
    ctx: Ctx = Depends(kitchen_or_owner),
    db: Session = Depends(get_db),
):
    item = db.scalar(select(MenuItem).where(MenuItem.id == item_id, MenuItem.outlet_id == ctx.outlet_id))
    if not item:
        raise HTTPException(404, "Menu item not found")
    item.available = p.available
    db.commit()
    payload = {"id": str(item.id), "name": item.name, "shortcode": item.shortcode, "available": item.available}
    await hub.emit(ctx.outlet_id, "menu.stock_changed", payload)
    return payload
