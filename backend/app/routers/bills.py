"""Restaurant Expenses, AI Bill Capture, Vendor Aliases, Stock Costing, and P&L Summary APIs."""
import re
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from ..config import settings
from ..db import get_db
from ..models import (
    BaseUnit, Bill, BillLineItem, BillPaymentMode, BillSource, BillStatus,
    CostType, MasterItem, Order, OrderStatus, RecurringExpense, Role,
    Vendor, VendorItemAlias,
)
from ..security import Ctx, roles
from ..services.bill_ocr import extract_bill_with_vision
from ..services.storage_svc import get_storage

router = APIRouter(prefix="/expenses", tags=["expenses-bills"])
staff = roles(Role.OWNER, Role.CASHIER)
owner_only = roles(Role.OWNER)

ALLOWED_UPLOAD_EXT = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".pdf": "application/pdf"}


def _serialize_bill(b: Bill) -> dict:
    return {
        "id": str(b.id),
        "vendor_id": str(b.vendor_id) if b.vendor_id else None,
        "vendor_name_raw": b.vendor_name_raw,
        "bill_date": b.bill_date.isoformat(),
        "invoice_number": b.invoice_number,
        "cost_type": b.cost_type.value,
        "category": b.category,
        "subtotal": float(b.subtotal),
        "tax_amount": float(b.tax_amount),
        "total_amount": float(b.total_amount),
        "payment_mode": b.payment_mode.value,
        "image_url": b.image_url,
        "status": b.status.value,
        "entry_source": b.entry_source.value,
        "has_math_mismatch": b.has_math_mismatch,
        "is_duplicate": b.is_duplicate,
        "notes": b.notes,
        "created_at": b.created_at,
        "line_items": [
            {
                "id": str(li.id),
                "raw_text": li.raw_text,
                "master_item_id": str(li.master_item_id) if li.master_item_id else None,
                "quantity": float(li.quantity),
                "unit": li.unit,
                "unit_price": float(li.unit_price),
                "line_total": float(li.line_total),
                "unit_multiplier": float(li.unit_multiplier),
                "confidence_score": float(li.confidence_score),
            }
            for li in b.line_items
        ],
    }


def _parse_date(s: str | None) -> date:
    if not s:
        return date.today()
    try:
        return date.fromisoformat(s[:10])
    except ValueError:
        return date.today()


def _upsert_vendor(db: Session, outlet_id: uuid.UUID, name: str, cost_type: CostType, category: str) -> Vendor | None:
    clean = name.strip()
    if not clean:
        return None
    v = db.scalar(select(Vendor).where(Vendor.outlet_id == outlet_id, func.lower(Vendor.name) == clean.lower()))
    if not v:
        v = Vendor(outlet_id=outlet_id, name=clean, default_cost_type=cost_type, default_category=category)
        db.add(v)
        db.flush()
    return v


# ---------- A. Vision OCR Bill Extraction ----------
@router.post("/extract")
async def extract_bill(file: UploadFile = File(...), ctx: Ctx = Depends(staff), db: Session = Depends(get_db)):
    import base64

    ext = Path(file.filename or "").suffix.lower()
    mime = ALLOWED_UPLOAD_EXT.get(ext)
    if not mime and file.content_type:
        ct = file.content_type.split(";")[0].strip().lower()
        ct_to_ext = {v: k for k, v in ALLOWED_UPLOAD_EXT.items()}
        if ct in ct_to_ext:
            mime = ct
            ext = ct_to_ext[ct]
    if not mime:
        raise HTTPException(422, "Upload an image (.jpg, .png, .webp) or PDF")
    raw = await file.read()
    if len(raw) > 10_000_000:
        raise HTTPException(413, "File must be under 10 MB")

    key = f"{ctx.outlet_id}/bills/{uuid.uuid4()}{ext}"
    storage_provider = "inline"
    object_key = key
    image_url = ""
    try:
        storage = get_storage()
        if storage.__class__.__name__ != "LocalDiskStorage":
            stored = storage.upload_file(key, raw, mime)
            image_url = stored.url
            storage_provider = stored.storage_provider
            object_key = stored.object_key
    except Exception:
        pass
    if not image_url:
        if mime.startswith("image/") and len(raw) <= 3_500_000:
            b64 = base64.b64encode(raw).decode("ascii")
            image_url = f"data:{mime};base64,{b64}"
        else:
            stored = get_storage().upload_file(key, raw, mime)
            image_url = stored.url
            storage_provider = stored.storage_provider
            object_key = stored.object_key

    def _safe_float(val, default: float = 0.0) -> float:
        if val is None:
            return default
        if isinstance(val, (int, float)):
            return float(val)
        cleaned = re.sub(r"[^0-9.\-]", "", str(val).replace(",", ""))
        try:
            return float(cleaned) if cleaned else default
        except ValueError:
            return default

    ocr = await extract_bill_with_vision(raw, mime)
    vendor_name = (ocr.get("vendor_name") or "").strip()
    bill_dt = _parse_date(ocr.get("bill_date"))
    subtotal = _safe_float(ocr.get("subtotal"), 0.0)
    tax_amount = _safe_float(ocr.get("tax_amount"), 0.0)
    total_amount = _safe_float(ocr.get("total_amount"), 0.0)
    cost_type = CostType.OPEX if ocr.get("predicted_cost_type") == "OPEX" else CostType.COGS
    category = (ocr.get("predicted_category") or "Other")[:60]

    vendor = db.scalar(select(Vendor).where(
        Vendor.outlet_id == ctx.outlet_id, func.lower(Vendor.name) == vendor_name.lower()
    )) if vendor_name else None

    # Guardrail 1: Normalize line math & auto-fill total if bill grand total was missing
    raw_lines = ocr.get("line_items") or []
    normalized_lines = []
    for item in raw_lines:
        raw_txt = (item.get("raw_text") or "").strip()[:240]
        if not raw_txt:
            continue
        qty = _safe_float(item.get("quantity"), 1.0) or 1.0
        up = _safe_float(item.get("unit_price"), 0.0)
        lt = _safe_float(item.get("line_total"), 0.0)
        if lt <= 0 and up > 0:
            lt = round(qty * up, 2)
        elif up <= 0 and lt > 0:
            up = round(lt / qty, 2)
        normalized_lines.append({**item, "raw_text": raw_txt, "quantity": qty, "unit_price": up, "line_total": lt})
    raw_lines = normalized_lines
    lines_sum = round(sum(_safe_float(x.get("line_total"), 0.0) for x in raw_lines), 2)
    if subtotal <= 0 and lines_sum > 0:
        subtotal = lines_sum
    if total_amount <= 0 and lines_sum > 0:
        total_amount = round(lines_sum + tax_amount, 2)
    has_math_mismatch = bool(raw_lines) and abs((lines_sum + tax_amount) - total_amount) > 1.0

    # Guardrail 2: Duplicate Check
    dup = None
    if vendor_name and total_amount > 0:
        dup = db.scalar(select(Bill).where(
            Bill.outlet_id == ctx.outlet_id,
            func.lower(Bill.vendor_name_raw) == vendor_name.lower(),
            Bill.bill_date == bill_dt,
            Bill.total_amount == total_amount,
        ))

    bill = Bill(
        outlet_id=ctx.outlet_id,
        vendor_id=vendor.id if vendor else None,
        vendor_name_raw=vendor_name,
        bill_date=bill_dt,
        invoice_number=(ocr.get("invoice_number") or "")[:80],
        cost_type=cost_type,
        category=category,
        subtotal=subtotal,
        tax_amount=tax_amount,
        total_amount=total_amount,
        payment_mode=BillPaymentMode.CASH,
        image_url=image_url,
        storage_provider=storage_provider,
        object_key=object_key,
        status=BillStatus.DRAFT,
        entry_source=BillSource.OCR_UPLOAD,
        has_math_mismatch=has_math_mismatch,
        is_duplicate=bool(dup),
        created_by=ctx.user.id,
    )
    db.add(bill)
    db.flush()

    # Guardrail 3: Auto-Alias Lookup
    aliases = {}
    if vendor:
        for al in db.scalars(select(VendorItemAlias).where(VendorItemAlias.vendor_id == vendor.id)):
            aliases[al.raw_bill_text] = al

    for item in raw_lines:
        raw_txt = (item.get("raw_text") or "").strip()[:240]
        if not raw_txt:
            continue
        al = aliases.get(raw_txt.lower())
        raw_conf = _safe_float(item.get("confidence"), 0.7)
        if raw_conf > 1.0 and raw_conf <= 100.0:
            raw_conf = raw_conf / 100.0
        safe_conf = round(min(1.0, max(0.0, raw_conf)), 3)
        db.add(BillLineItem(
            outlet_id=ctx.outlet_id,
            bill_id=bill.id,
            raw_text=raw_txt,
            master_item_id=al.master_item_id if al else None,
            quantity=max(0.001, _safe_float(item.get("quantity"), 1.0)),
            unit=(str(item.get("unit") or "pcs").strip() or "pcs")[:30],
            unit_price=max(0.0, _safe_float(item.get("unit_price"), 0.0)),
            line_total=max(0.0, _safe_float(item.get("line_total"), 0.0)),
            unit_multiplier=max(0.001, float(al.unit_multiplier)) if al else 1.0,
            confidence_score=safe_conf,
        ))

    db.commit()
    loaded = db.scalar(select(Bill).options(selectinload(Bill.line_items)).where(Bill.id == bill.id))
    return _serialize_bill(loaded) | {"ocr_error": ocr.get("ocr_error", "")}


# ---------- B. Confirm & Commit (Single Transaction) ----------
class ConfirmLineIn(BaseModel):
    raw_text: str
    master_item_id: uuid.UUID | None = None
    quantity: float = Field(gt=0)
    unit: str = "pcs"
    unit_price: float = Field(ge=0)
    line_total: float = Field(ge=0)
    unit_multiplier: float = Field(default=1, gt=0)
    confidence_score: float = 1.0
    remember_alias: bool = False


class ConfirmBillIn(BaseModel):
    vendor_name: str = ""
    bill_date: date
    invoice_number: str = ""
    cost_type: CostType
    category: str
    subtotal: float = Field(ge=0)
    tax_amount: float = Field(ge=0)
    total_amount: float = Field(ge=0)
    payment_mode: BillPaymentMode = BillPaymentMode.CASH
    notes: str = ""
    line_items: list[ConfirmLineIn] = []


def _adjust_cogs_stock(db: Session, outlet_id: uuid.UUID, line_items, direction: int = 1):
    for li in line_items:
        if not li.master_item_id:
            continue
        mi = db.get(MasterItem, li.master_item_id)
        if not mi or mi.outlet_id != outlet_id:
            continue
        base_units = float(li.quantity) * float(li.unit_multiplier)
        mi.current_stock_qty = max(0.0, float(mi.current_stock_qty) + direction * base_units)
        if direction > 0 and base_units > 0 and float(li.line_total) > 0:
            mi.latest_unit_cost = round(float(li.line_total) / base_units, 4)


def _apply_cogs_stock(db: Session, outlet_id: uuid.UUID, line_items: list[ConfirmLineIn]):
    _adjust_cogs_stock(db, outlet_id, line_items, direction=1)


@router.post("/{bill_id}/confirm")
def confirm_bill(bill_id: uuid.UUID, p: ConfirmBillIn, ctx: Ctx = Depends(staff), db: Session = Depends(get_db)):
    bill = db.scalar(select(Bill).options(selectinload(Bill.line_items)).where(
        Bill.id == bill_id, Bill.outlet_id == ctx.outlet_id
    ))
    if not bill:
        raise HTTPException(404, "Bill not found")
    if bill.status == BillStatus.APPROVED:
        raise HTTPException(409, "Bill already approved")

    vendor_name_clean = p.vendor_name.strip()[:160]
    category_clean = (p.category or "Other").strip()[:60] or "Other"
    vendor = _upsert_vendor(db, ctx.outlet_id, vendor_name_clean, p.cost_type, category_clean)
    bill.vendor_id = vendor.id if vendor else None
    bill.vendor_name_raw = vendor_name_clean
    bill.bill_date = p.bill_date
    bill.invoice_number = p.invoice_number.strip()[:80]
    bill.cost_type = p.cost_type
    bill.category = category_clean
    bill.subtotal, bill.tax_amount, bill.total_amount = p.subtotal, p.tax_amount, p.total_amount
    bill.payment_mode, bill.notes = p.payment_mode, (p.notes or "")[:400]
    bill.has_math_mismatch = bool(p.line_items) and abs(sum(l.line_total for l in p.line_items) + p.tax_amount - p.total_amount) > 1.0
    bill.status = BillStatus.APPROVED

    bill.line_items.clear()
    db.flush()
    valid_master_ids = {
        m.id for m in db.scalars(select(MasterItem).where(MasterItem.outlet_id == ctx.outlet_id))
    }
    pending_aliases: dict[str, VendorItemAlias] = {}
    for li in p.line_items:
        safe_master_id = li.master_item_id if li.master_item_id in valid_master_ids else None
        conf = li.confidence_score / 100.0 if 1.0 < li.confidence_score <= 100.0 else li.confidence_score
        safe_conf = round(min(1.0, max(0.0, conf)), 3)
        bill.line_items.append(BillLineItem(
            outlet_id=ctx.outlet_id, bill_id=bill.id, raw_text=li.raw_text.strip()[:240],
            master_item_id=safe_master_id, quantity=max(0.001, li.quantity), unit=(li.unit.strip() or "pcs")[:30],
            unit_price=max(0.0, li.unit_price), line_total=max(0.0, li.line_total),
            unit_multiplier=max(0.001, li.unit_multiplier), confidence_score=safe_conf,
        ))
        if li.remember_alias and vendor and safe_master_id:
            norm = li.raw_text.strip().lower()[:240]
            al = pending_aliases.get(norm) or db.scalar(select(VendorItemAlias).where(
                VendorItemAlias.vendor_id == vendor.id, VendorItemAlias.raw_bill_text == norm
            ))
            if not al:
                al = VendorItemAlias(
                    outlet_id=ctx.outlet_id, vendor_id=vendor.id, raw_bill_text=norm,
                    master_item_id=safe_master_id, unit_multiplier=li.unit_multiplier,
                )
                db.add(al)
                pending_aliases[norm] = al
            else:
                al.master_item_id, al.unit_multiplier = safe_master_id, li.unit_multiplier

    if p.cost_type == CostType.COGS:
        _apply_cogs_stock(db, ctx.outlet_id, p.line_items)

    db.commit()
    return _serialize_bill(bill)


# ---------- C. Fast Manual Entry & Recurring Bills ----------
class ManualBillIn(BaseModel):
    vendor_name: str = ""
    bill_date: date = Field(default_factory=date.today)
    invoice_number: str = ""
    cost_type: CostType
    category: str
    amount: float = Field(gt=0)
    tax_amount: float = Field(default=0, ge=0)
    payment_mode: BillPaymentMode = BillPaymentMode.CASH
    notes: str = ""
    line_items: list[ConfirmLineIn] = []


@router.post("/manual")
def create_manual_bill(p: ManualBillIn, ctx: Ctx = Depends(staff), db: Session = Depends(get_db)):
    vendor = _upsert_vendor(db, ctx.outlet_id, p.vendor_name, p.cost_type, p.category)
    subtotal = max(0.0, p.amount - p.tax_amount)
    bill = Bill(
        outlet_id=ctx.outlet_id, vendor_id=vendor.id if vendor else None,
        vendor_name_raw=p.vendor_name.strip(), bill_date=p.bill_date,
        invoice_number=p.invoice_number.strip(), cost_type=p.cost_type, category=p.category,
        subtotal=subtotal, tax_amount=p.tax_amount, total_amount=p.amount,
        payment_mode=p.payment_mode, status=BillStatus.APPROVED,
        entry_source=BillSource.MANUAL, notes=p.notes, created_by=ctx.user.id,
    )
    db.add(bill)
    db.flush()
    for li in p.line_items:
        bill.line_items.append(BillLineItem(
            outlet_id=ctx.outlet_id, bill_id=bill.id, raw_text=li.raw_text,
            master_item_id=li.master_item_id, quantity=li.quantity, unit=li.unit,
            unit_price=li.unit_price, line_total=li.line_total,
            unit_multiplier=li.unit_multiplier, confidence_score=1.0,
        ))
    if p.cost_type == CostType.COGS and p.line_items:
        _apply_cogs_stock(db, ctx.outlet_id, p.line_items)
    db.commit()
    return _serialize_bill(bill)


@router.get("/bills")
def list_bills(
    start_date: date | None = None,
    end_date: date | None = None,
    cost_type: CostType | None = None,
    category: str | None = None,
    status: BillStatus | None = None,
    ctx: Ctx = Depends(staff),
    db: Session = Depends(get_db),
):
    q = select(Bill).options(selectinload(Bill.line_items)).where(Bill.outlet_id == ctx.outlet_id)
    if start_date:
        q = q.where(Bill.bill_date >= start_date)
    if end_date:
        q = q.where(Bill.bill_date <= end_date)
    if cost_type:
        q = q.where(Bill.cost_type == cost_type)
    if category:
        q = q.where(Bill.category == category)
    if status:
        q = q.where(Bill.status == status)
    else:
        q = q.where(Bill.status != BillStatus.ARCHIVED)
    return [_serialize_bill(b) for b in db.scalars(q.order_by(Bill.bill_date.desc(), Bill.created_at.desc()).limit(200))]


@router.post("/{bill_id}/archive")
def archive_bill(bill_id: uuid.UUID, ctx: Ctx = Depends(owner_only), db: Session = Depends(get_db)):
    """Soft-archive a bill: excludes it from Ledger/KPIs and reverses COGS stock if it was approved."""
    bill = db.scalar(select(Bill).options(selectinload(Bill.line_items)).where(
        Bill.id == bill_id, Bill.outlet_id == ctx.outlet_id
    ))
    if not bill:
        raise HTTPException(404, "Bill not found")
    if bill.status == BillStatus.ARCHIVED:
        return _serialize_bill(bill)
    was_approved = bill.status == BillStatus.APPROVED
    bill.status = BillStatus.ARCHIVED
    if was_approved and bill.cost_type == CostType.COGS and bill.line_items:
        _adjust_cogs_stock(db, ctx.outlet_id, bill.line_items, direction=-1)
    db.commit()
    return _serialize_bill(bill)


@router.post("/{bill_id}/restore")
def restore_bill(bill_id: uuid.UUID, ctx: Ctx = Depends(owner_only), db: Session = Depends(get_db)):
    """Restore an archived bill back to Approved (or Draft if amount is 0) and re-apply COGS stock."""
    bill = db.scalar(select(Bill).options(selectinload(Bill.line_items)).where(
        Bill.id == bill_id, Bill.outlet_id == ctx.outlet_id
    ))
    if not bill:
        raise HTTPException(404, "Bill not found")
    if bill.status != BillStatus.ARCHIVED:
        return _serialize_bill(bill)
    target = BillStatus.APPROVED if float(bill.total_amount or 0) > 0 else BillStatus.DRAFT
    bill.status = target
    if target == BillStatus.APPROVED and bill.cost_type == CostType.COGS and bill.line_items:
        _adjust_cogs_stock(db, ctx.outlet_id, bill.line_items, direction=1)
    db.commit()
    return _serialize_bill(bill)


@router.delete("/{bill_id}")
def delete_bill(bill_id: uuid.UUID, ctx: Ctx = Depends(staff), db: Session = Depends(get_db)):
    """Permanently delete a bill. Cashiers can delete DRAFT scans; Owners/Admins can delete any bill."""
    bill = db.scalar(select(Bill).options(selectinload(Bill.line_items)).where(
        Bill.id == bill_id, Bill.outlet_id == ctx.outlet_id
    ))
    if not bill:
        raise HTTPException(404, "Bill not found")
    if bill.status != BillStatus.DRAFT and ctx.user.role not in (Role.OWNER, Role.CAFE_ADMIN, Role.SUPER_ADMIN):
        raise HTTPException(403, "Only Cafe Owner / Admin can delete approved or archived expenses")
    if bill.status == BillStatus.APPROVED and bill.cost_type == CostType.COGS and bill.line_items:
        _adjust_cogs_stock(db, ctx.outlet_id, bill.line_items, direction=-1)
    obj_key = bill.object_key
    provider = bill.storage_provider
    db.delete(bill)
    db.commit()
    if obj_key and provider in ("cloudinary", "r2", "local"):
        try:
            get_storage().delete_file(obj_key)
        except Exception:
            pass
    return {"ok": True, "deleted_id": str(bill_id)}


class RecurringIn(BaseModel):
    title: str
    cost_type: CostType = CostType.OPEX
    category: str = "Rent"
    amount: float = Field(gt=0)
    day_of_month: int = Field(ge=1, le=28, default=1)
    is_active: bool = True


@router.get("/recurring")
def list_recurring(ctx: Ctx = Depends(staff), db: Session = Depends(get_db)):
    rows = db.scalars(select(RecurringExpense).where(RecurringExpense.outlet_id == ctx.outlet_id))
    return [
        {"id": str(r.id), "title": r.title, "cost_type": r.cost_type.value, "category": r.category,
         "amount": float(r.amount), "day_of_month": r.day_of_month, "is_active": r.is_active,
         "last_generated_month": r.last_generated_month}
        for r in rows
    ]


@router.post("/recurring")
def add_recurring(p: RecurringIn, ctx: Ctx = Depends(owner_only), db: Session = Depends(get_db)):
    r = RecurringExpense(outlet_id=ctx.outlet_id, **p.model_dump())
    db.add(r)
    db.commit()
    return {"id": str(r.id)}


@router.post("/recurring/generate")
def generate_due_recurring(ctx: Ctx = Depends(staff), db: Session = Depends(get_db)):
    """Helper / cron endpoint: creates DRAFT bills for any active recurring expense due this month."""
    today = date.today()
    ym = today.strftime("%Y-%m")
    created = 0
    for r in db.scalars(select(RecurringExpense).where(
        RecurringExpense.outlet_id == ctx.outlet_id, RecurringExpense.is_active.is_(True)
    )):
        if r.day_of_month <= today.day and r.last_generated_month != ym:
            db.add(Bill(
                outlet_id=ctx.outlet_id, vendor_name_raw=r.title, bill_date=today.replace(day=r.day_of_month),
                cost_type=r.cost_type, category=r.category, subtotal=r.amount, tax_amount=0, total_amount=r.amount,
                payment_mode=BillPaymentMode.BANK, status=BillStatus.DRAFT, entry_source=BillSource.RECURRING,
                notes=f"Auto-generated recurring bill ({ym})", created_by=ctx.user.id,
            ))
            r.last_generated_month = ym
            created += 1
    db.commit()
    return {"generated": created}


# ---------- Vendors & Master Items ----------
class MasterItemIn(BaseModel):
    name: str
    base_unit: BaseUnit = BaseUnit.g
    current_stock_qty: float = 0
    latest_unit_cost: float = 0


@router.get("/master-items")
def list_master_items(ctx: Ctx = Depends(staff), db: Session = Depends(get_db)):
    rows = db.scalars(select(MasterItem).where(MasterItem.outlet_id == ctx.outlet_id).order_by(MasterItem.name))
    return [
        {"id": str(m.id), "name": m.name, "base_unit": m.base_unit.value,
         "current_stock_qty": float(m.current_stock_qty), "latest_unit_cost": float(m.latest_unit_cost)}
        for m in rows
    ]


@router.post("/master-items")
def add_master_item(p: MasterItemIn, ctx: Ctx = Depends(staff), db: Session = Depends(get_db)):
    ex = db.scalar(select(MasterItem).where(
        MasterItem.outlet_id == ctx.outlet_id, func.lower(MasterItem.name) == p.name.strip().lower()
    ))
    if ex:
        raise HTTPException(409, "Master item already exists")
    m = MasterItem(outlet_id=ctx.outlet_id, name=p.name.strip(), base_unit=p.base_unit,
                   current_stock_qty=p.current_stock_qty, latest_unit_cost=p.latest_unit_cost)
    db.add(m)
    db.commit()
    return {"id": str(m.id), "name": m.name, "base_unit": m.base_unit.value,
            "current_stock_qty": float(m.current_stock_qty), "latest_unit_cost": float(m.latest_unit_cost)}


# ---------- D. Financial Summary (COGS / OpEx / Food Cost % / Net Profit) ----------
@router.get("/summary")
def expenses_summary(
    start_date: date | None = None,
    end_date: date | None = None,
    total_sales: float | None = None,
    ctx: Ctx = Depends(staff),
    db: Session = Depends(get_db),
):
    end_date = end_date or date.today()
    start_date = start_date or end_date.replace(day=1)

    total_cogs = 0.0
    total_opex = 0.0
    by_category: dict[str, float] = {}

    for b in db.scalars(select(Bill).where(
        Bill.outlet_id == ctx.outlet_id,
        Bill.status == BillStatus.APPROVED,
        Bill.bill_date >= start_date,
        Bill.bill_date <= end_date,
    )):
        amt = float(b.total_amount)
        if b.cost_type == CostType.COGS:
            total_cogs += amt
        else:
            total_opex += amt
        by_category[b.category] = round(by_category.get(b.category, 0.0) + amt, 2)

    if total_sales is None:
        ist = timezone(timedelta(hours=5, minutes=30))
        s_dt = datetime(start_date.year, start_date.month, start_date.day, tzinfo=ist)
        e_dt = datetime(end_date.year, end_date.month, end_date.day, tzinfo=ist) + timedelta(days=1)
        total_sales = float(db.scalar(select(func.coalesce(func.sum(Order.total), 0)).where(
            Order.outlet_id == ctx.outlet_id, Order.status == OrderStatus.PAID,
            Order.paid_at >= s_dt, Order.paid_at < e_dt,
        )) or 0)

    gross_profit = round(total_sales - total_cogs, 2)
    net_profit = round(gross_profit - total_opex, 2)
    food_cost_pct = round((total_cogs / total_sales) * 100, 2) if total_sales > 0 else 0.0

    return {
        "start_date": start_date.isoformat(),
        "end_date": end_date.isoformat(),
        "total_cogs": round(total_cogs, 2),
        "total_opex": round(total_opex, 2),
        "total_expenses": round(total_cogs + total_opex, 2),
        "by_category": by_category,
        "total_sales": round(total_sales, 2),
        "food_cost_pct": food_cost_pct,
        "gross_profit": gross_profit,
        "net_profit": net_profit,
    }
