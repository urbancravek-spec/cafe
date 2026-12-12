import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from ..db import get_db
from ..models import (DiningTable, Kot, Order, OrderItem, OrderStatus, OrderType, Role,
                      VoidLog)
from ..security import Ctx, roles, tenant_ctx
from ..services.gst import compute_totals
from ..services.hub import hub
from ..services.whatsapp import send_wa_confirmation

router = APIRouter(prefix="/orders", tags=["orders"])


class ItemIn(BaseModel):
    id: uuid.UUID
    menu_item_id: uuid.UUID | None = None
    kot_id: uuid.UUID | None = None
    name: str
    variant: str = ""
    addons: list = []
    qty: int = Field(gt=0)
    unit_price: float = Field(ge=0)
    tax_rate: float = Field(ge=0, le=28)
    is_void: bool = False


class KotIn(BaseModel):
    id: uuid.UUID
    kot_no: int


class VoidIn(BaseModel):
    item_id: uuid.UUID
    reason: str = Field(min_length=3)


class OrderIn(BaseModel):
    id: uuid.UUID
    table_id: uuid.UUID | None = None
    order_type: OrderType = OrderType.DINE_IN
    status: OrderStatus = OrderStatus.RUNNING
    bill_no: str = ""
    customer_name: str = ""
    customer_phone: str = ""
    discount_type: str = "FLAT"
    discount_value: float = 0
    payments: list = []
    items: list[ItemIn]
    kots: list[KotIn] = []
    voids: list[VoidIn] = []
    created_at: datetime | None = None


def _serialize(o: Order) -> dict:
    return {"id": str(o.id), "table_id": str(o.table_id) if o.table_id else None,
            "table_label": o.table.label if getattr(o, "table", None) else None,
            "order_type": o.order_type, "source": o.source, "status": o.status, "bill_no": o.bill_no,
            "customer_name": o.customer_name, "customer_phone": o.customer_phone,
            "payment_method": getattr(o, "payment_method", "") or ("DINE_IN" if o.table_id else ("UPI" if o.payments else "COD")),
            "delivery_address": getattr(o, "delivery_address", "") or "",
            "upi_ref": getattr(o, "upi_ref", "") or "",
            "subtotal": float(o.subtotal), "discount_amount": float(o.discount_amount),
            "tax_amount": float(o.tax_amount), "total": float(o.total), "payments": o.payments,
            "created_at": o.created_at,
            "items": [{"id": str(i.id), "menu_item_id": str(i.menu_item_id) if i.menu_item_id else None,
                       "name": i.name, "variant": i.variant, "addons": i.addons,
                       "qty": i.qty, "unit_price": float(i.unit_price), "tax_rate": float(i.tax_rate),
                       "kot_id": str(i.kot_id) if i.kot_id else None, "is_void": i.is_void}
                      for i in o.items]}


def next_bill_no(db: Session, outlet_id) -> str:
    today = datetime.now(timezone.utc).date()
    n = db.scalar(select(func.count()).select_from(Order).where(
        Order.outlet_id == outlet_id, Order.bill_no != "",
        func.date(Order.created_at) == today)) or 0
    return f"{today:%y%m%d}-{n + 1:04d}"


def upsert_order(db: Session, ctx: Ctx, p: OrderIn) -> Order:
    """Idempotent: safe to call repeatedly with the same client UUIDs (offline sync retries)."""
    oid = ctx.outlet_id
    o = db.get(Order, p.id)
    if o and o.outlet_id != oid:
        raise HTTPException(409, "ID conflict")
    if p.table_id:
        t = db.get(DiningTable, p.table_id)
        if not t or t.outlet_id != oid:
            raise HTTPException(404, "Table not found")
    if not o:
        o = Order(id=p.id, outlet_id=oid, created_by=ctx.user.id, source="POS",
                  created_at=p.created_at or datetime.now(timezone.utc))
        db.add(o)
        db.flush()
    if o.status in (OrderStatus.PAID, OrderStatus.CANCELLED) and p.status == o.status:
        return o  # already final; replay is a no-op

    # KOTs
    have_kots = {k.id for k in db.scalars(select(Kot).where(Kot.order_id == o.id))}
    for k in p.kots:
        if k.id not in have_kots:
            kot = db.get(Kot, k.id)
            if kot:
                raise HTTPException(409, "KOT id conflict")
            db.add(Kot(id=k.id, outlet_id=oid, order_id=o.id, kot_no=k.kot_no))
    db.flush()

    # Items + mandatory void reasons for post-KOT removals
    reasons = {v.item_id: v.reason.strip() for v in p.voids}
    existing = {i.id: i for i in o.items}
    for it in p.items:
        row = existing.get(it.id)
        if row is None:
            clash = db.get(OrderItem, it.id)
            if clash:
                raise HTTPException(409, "Item ID conflict")
            row = OrderItem(id=it.id, outlet_id=oid, order_id=o.id)
            o.items.append(row)
        became_void = it.is_void and not row.is_void
        if became_void and (row.kot_id or it.kot_id):
            if it.id not in reasons:
                raise HTTPException(422, f"Reason required to void '{it.name}' after KOT")
            db.add(VoidLog(outlet_id=oid, order_id=o.id, order_item_id=it.id, item_name=it.name,
                           qty=it.qty, amount=it.unit_price * it.qty, reason=reasons[it.id],
                           user_id=ctx.user.id))
        row.menu_item_id, row.kot_id = it.menu_item_id, it.kot_id
        row.name, row.variant, row.addons = it.name, it.variant, it.addons
        # price/qty of a KOT-sent item are immutable (only voidable)
        if not row.kot_id or row.qty is None:
            row.qty, row.unit_price, row.tax_rate = it.qty, it.unit_price, it.tax_rate
        row.is_void = it.is_void

    o.table_id, o.order_type = p.table_id, p.order_type
    o.customer_name, o.customer_phone = p.customer_name, p.customer_phone
    o.discount_type, o.discount_value = p.discount_type, p.discount_value
    t = compute_totals([{"qty": i.qty, "unit_price": i.unit_price, "tax_rate": i.tax_rate,
                         "is_void": i.is_void} for i in o.items], p.discount_type, p.discount_value)
    o.subtotal, o.discount_amount, o.tax_amount, o.total = (
        t["subtotal"], t["discount_amount"], t["tax_amount"], t["total"])
    o.status = p.status
    if p.status in (OrderStatus.BILLED, OrderStatus.PAID):
        o.bill_no = o.bill_no or p.bill_no or next_bill_no(db, oid)
    if p.status == OrderStatus.PAID:
        paid = sum(float(x.get("amount", 0)) for x in p.payments)
        if abs(paid - float(o.total)) > 0.5:
            raise HTTPException(422, f"Payments ({paid}) do not match total ({o.total})")
        o.payments, o.paid_at = p.payments, o.paid_at or datetime.now(timezone.utc)
    return o


@router.post("/sync")
async def sync(batch: list[OrderIn], ctx: Ctx = Depends(roles(Role.OWNER, Role.CASHIER, Role.CAPTAIN)),
               db: Session = Depends(get_db)):
    """Offline queue flush. Each order is committed independently so one bad order can't block the queue."""
    results = []
    for p in batch:
        try:
            o = upsert_order(db, ctx, p)
            db.commit()
            await hub.emit(ctx.outlet_id, "order.updated", _serialize(o))
            results.append({"id": str(p.id), "ok": True, "bill_no": o.bill_no})
        except HTTPException as e:
            db.rollback()
            results.append({"id": str(p.id), "ok": False, "error": e.detail, "permanent": e.status_code < 500})
    return results


@router.get("")
def list_orders(status: OrderStatus | None = None, ctx: Ctx = Depends(tenant_ctx), db: Session = Depends(get_db)):
    q = select(Order).options(selectinload(Order.items), selectinload(Order.table)).where(Order.outlet_id == ctx.outlet_id)
    if status:
        q = q.where(Order.status == status)
    else:
        q = q.where(Order.status.in_([OrderStatus.PENDING_ACCEPT, OrderStatus.RUNNING, OrderStatus.BILLED]))
    return [_serialize(o) for o in db.scalars(q.order_by(Order.created_at.desc()).limit(300))]


def _get_pending(db, ctx, order_id) -> Order:
    o = db.scalar(select(Order).options(selectinload(Order.items), selectinload(Order.table)).where(
        Order.id == order_id, Order.outlet_id == ctx.outlet_id))
    if not o:
        raise HTTPException(404, "Order not found")
    if o.status != OrderStatus.PENDING_ACCEPT:
        raise HTTPException(409, "Order is not pending")
    return o


@router.post("/{order_id}/accept")
async def accept(order_id: uuid.UUID, kot_id: uuid.UUID | None = None,
                 ctx: Ctx = Depends(roles(Role.OWNER, Role.CAFE_ADMIN, Role.CASHIER)), db: Session = Depends(get_db)):
    """Accept a web/WhatsApp order: creates KOT, moves to RUNNING, WhatsApp confirmation sent.
    The POS prints the KOT upon the returned payload (kot_no + items)."""
    o = _get_pending(db, ctx, order_id)
    kn = (db.scalar(select(func.max(Kot.kot_no)).where(Kot.outlet_id == ctx.outlet_id)) or 0) + 1
    kot = Kot(id=kot_id or uuid.uuid4(), outlet_id=ctx.outlet_id, order_id=o.id, kot_no=kn)
    db.add(kot)
    db.flush()
    for i in o.items:
        i.kot_id = kot.id
    o.status = OrderStatus.RUNNING
    db.commit()
    data = _serialize(o) | {"kot": {"id": str(kot.id), "kot_no": kn}}
    await hub.emit(ctx.outlet_id, "order.accepted", data)
    if o.customer_phone:
        await send_wa_confirmation(db, o)
    return data


@router.post("/{order_id}/reject")
async def reject(order_id: uuid.UUID, reason: str = "",
                 ctx: Ctx = Depends(roles(Role.OWNER, Role.CAFE_ADMIN, Role.CASHIER)), db: Session = Depends(get_db)):
    o = _get_pending(db, ctx, order_id)
    o.status = OrderStatus.REJECTED
    db.commit()
    await hub.emit(ctx.outlet_id, "order.updated", _serialize(o))
    return {"ok": True}
