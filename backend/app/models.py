"""Multi-tenant schema. Every operational table carries `outlet_id`."""
import enum
import uuid
from datetime import date, datetime, timezone

from sqlalchemy import (JSON, Boolean, Date, DateTime, Enum, ForeignKey, Index,
                        Integer, Numeric, String, Text, UniqueConstraint, Uuid)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base


def now():
    return datetime.now(timezone.utc)


def new_id():
    return uuid.uuid4()


class Role(str, enum.Enum):
    SUPER_ADMIN = "SUPER_ADMIN"
    CAFE_ADMIN = "CAFE_ADMIN"
    OWNER = "OWNER"
    CASHIER = "CASHIER"
    CAPTAIN = "CAPTAIN"
    KITCHEN = "KITCHEN"
    CUSTOMER = "CUSTOMER"


class ApplicationStatus(str, enum.Enum):
    PENDING = "PENDING"
    APPROVED = "APPROVED"
    REJECTED = "REJECTED"


class SubStatus(str, enum.Enum):
    TRIAL = "TRIAL"
    ACTIVE = "ACTIVE"
    SUSPENDED = "SUSPENDED"
    EXPIRED = "EXPIRED"


class OrderType(str, enum.Enum):
    DINE_IN = "DINE_IN"
    TAKEAWAY = "TAKEAWAY"
    ONLINE = "ONLINE"


class OrderStatus(str, enum.Enum):
    PENDING_ACCEPT = "PENDING_ACCEPT"  # web/WhatsApp order awaiting cashier
    RUNNING = "RUNNING"                # KOT sent
    BILLED = "BILLED"                  # awaiting payment
    PAID = "PAID"
    CANCELLED = "CANCELLED"
    REJECTED = "REJECTED"


class Organization(Base):
    __tablename__ = "organizations"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(200))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class Outlet(Base):
    __tablename__ = "outlets"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"))
    name: Mapped[str] = mapped_column(String(200))
    slug: Mapped[str] = mapped_column(String(80), unique=True, index=True)
    address: Mapped[str] = mapped_column(String(400), default="")
    city: Mapped[str] = mapped_column(String(100), default="")
    owner_email: Mapped[str] = mapped_column(String(200), default="")
    phone: Mapped[str] = mapped_column(String(20), default="")
    gstin: Mapped[str] = mapped_column(String(15), default="")
    fssai: Mapped[str] = mapped_column(String(14), default="")
    upi_id: Mapped[str] = mapped_column(String(80), default="")
    paper_width: Mapped[int] = mapped_column(Integer, default=80)  # 58 | 80
    default_gst_rate: Mapped[float] = mapped_column(Numeric(5, 2), default=5)
    wa_phone_number_id: Mapped[str] = mapped_column(String(40), default="", index=True)
    subscription_status: Mapped[SubStatus] = mapped_column(Enum(SubStatus), default=SubStatus.TRIAL)
    subscription_expires_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    razorpay_subscription_id: Mapped[str] = mapped_column(String(80), default="")
    ui_settings: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class User(Base):
    __tablename__ = "users"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("outlets.id"), nullable=True, index=True)
    name: Mapped[str] = mapped_column(String(100))
    username: Mapped[str] = mapped_column(String(50), unique=True)
    email: Mapped[str | None] = mapped_column(String(200), unique=True, nullable=True, index=True)
    phone: Mapped[str | None] = mapped_column(String(20), unique=True, nullable=True, index=True)
    email_verified: Mapped[bool] = mapped_column(Boolean, default=False)
    password_hash: Mapped[str | None] = mapped_column(String(100), nullable=True)
    auth_provider: Mapped[str] = mapped_column(String(20), default="pin")
    pin_hash: Mapped[str] = mapped_column(String(100))
    role: Mapped[Role] = mapped_column(Enum(Role))
    must_change_password: Mapped[bool] = mapped_column(Boolean, default=False)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    failed_attempts: Mapped[int] = mapped_column(Integer, default=0)
    locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    profile_data: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class CafeApplication(Base):
    __tablename__ = "cafe_applications"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    cafe_name: Mapped[str] = mapped_column(String(200))
    owner_name: Mapped[str] = mapped_column(String(120))
    owner_email: Mapped[str] = mapped_column(String(200), index=True)
    owner_phone: Mapped[str] = mapped_column(String(20), default="")
    city: Mapped[str] = mapped_column(String(100), default="")
    table_count: Mapped[int] = mapped_column(Integer, default=10)
    status: Mapped[ApplicationStatus] = mapped_column(Enum(ApplicationStatus), default=ApplicationStatus.PENDING)
    reviewed_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class Category(Base):
    __tablename__ = "categories"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    name: Mapped[str] = mapped_column(String(100))
    color: Mapped[str] = mapped_column(String(9), default="#6366f1")
    sort: Mapped[int] = mapped_column(Integer, default=0)
    __table_args__ = (UniqueConstraint("outlet_id", "name"),)


class MenuItem(Base):
    __tablename__ = "menu_items"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    category_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("categories.id"))
    name: Mapped[str] = mapped_column(String(150))
    description: Mapped[str] = mapped_column(Text, default="")
    shortcode: Mapped[str] = mapped_column(String(3))
    is_veg: Mapped[bool] = mapped_column(Boolean, default=True)
    price: Mapped[float] = mapped_column(Numeric(10, 2))
    tax_rate: Mapped[float | None] = mapped_column(Numeric(5, 2), nullable=True)  # None => outlet default
    variants: Mapped[list] = mapped_column(JSON, default=list)  # [{name, price}]
    addons: Mapped[list] = mapped_column(JSON, default=list)    # [{name, price}]
    image_url: Mapped[str] = mapped_column(Text, default="")
    storage_provider: Mapped[str] = mapped_column(String(20), default="local")
    object_key: Mapped[str] = mapped_column(String(300), default="")
    available: Mapped[bool] = mapped_column(Boolean, default=True)
    __table_args__ = (UniqueConstraint("outlet_id", "shortcode"),)


class DiningTable(Base):
    __tablename__ = "dining_tables"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    label: Mapped[str] = mapped_column(String(20))
    section: Mapped[str] = mapped_column(String(50), default="Main")
    seats: Mapped[int] = mapped_column(Integer, default=4)
    x: Mapped[int] = mapped_column(Integer, default=0)
    y: Mapped[int] = mapped_column(Integer, default=0)
    __table_args__ = (UniqueConstraint("outlet_id", "label"),)


class Order(Base):
    __tablename__ = "orders"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True)  # client-generated (offline-first)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    table_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("dining_tables.id"), nullable=True)
    bill_no: Mapped[str] = mapped_column(String(30), default="")
    order_type: Mapped[OrderType] = mapped_column(Enum(OrderType), default=OrderType.DINE_IN)
    source: Mapped[str] = mapped_column(String(20), default="POS")  # POS | WEB | WHATSAPP
    status: Mapped[OrderStatus] = mapped_column(Enum(OrderStatus), default=OrderStatus.RUNNING)
    customer_name: Mapped[str] = mapped_column(String(100), default="")
    customer_phone: Mapped[str] = mapped_column(String(20), default="")
    discount_type: Mapped[str] = mapped_column(String(10), default="FLAT")  # FLAT | PERCENT
    discount_value: Mapped[float] = mapped_column(Numeric(10, 2), default=0)
    subtotal: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    discount_amount: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    tax_amount: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    total: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    payments: Mapped[list] = mapped_column(JSON, default=list)  # [{mode: CASH|UPI, amount}]
    payment_method: Mapped[str] = mapped_column(String(20), default="")  # UPI | COD | DINE_IN
    delivery_address: Mapped[str] = mapped_column(String(400), default="")
    upi_ref: Mapped[str] = mapped_column(String(100), default="")
    razorpay_order_id: Mapped[str] = mapped_column(String(60), default="")
    created_by: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now, onupdate=now)
    table: Mapped["DiningTable | None"] = relationship("DiningTable")
    items: Mapped[list["OrderItem"]] = relationship(back_populates="order", cascade="all, delete-orphan")
    __table_args__ = (Index("ix_orders_outlet_created", "outlet_id", "created_at"),)


class OrderItem(Base):
    __tablename__ = "order_items"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True)  # client-generated
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    order_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("orders.id"), index=True)
    menu_item_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("menu_items.id"), nullable=True)
    kot_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("kots.id"), nullable=True)
    name: Mapped[str] = mapped_column(String(200))
    variant: Mapped[str] = mapped_column(String(80), default="")
    addons: Mapped[list] = mapped_column(JSON, default=list)
    qty: Mapped[int] = mapped_column(Integer)
    unit_price: Mapped[float] = mapped_column(Numeric(10, 2))  # incl. variant + addons
    tax_rate: Mapped[float] = mapped_column(Numeric(5, 2), default=5)
    is_void: Mapped[bool] = mapped_column(Boolean, default=False)
    order: Mapped[Order] = relationship(back_populates="items")


class Kot(Base):
    __tablename__ = "kots"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    order_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("orders.id"), index=True)
    kot_no: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(20), default="PENDING")  # PENDING | PREPARING | READY | SERVED
    printed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class VoidLog(Base):
    __tablename__ = "void_logs"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    order_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("orders.id"))
    order_item_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    item_name: Mapped[str] = mapped_column(String(200))
    qty: Mapped[int] = mapped_column(Integer)
    amount: Mapped[float] = mapped_column(Numeric(10, 2))
    reason: Mapped[str] = mapped_column(Text)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class Expense(Base):
    __tablename__ = "expenses"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    category: Mapped[str] = mapped_column(String(40))  # Milk, Beans, Packaging, Rent, Salary, Other
    amount: Mapped[float] = mapped_column(Numeric(12, 2))
    note: Mapped[str] = mapped_column(String(300), default="")
    receipt_path: Mapped[str] = mapped_column(String(300), default="")
    spent_on: Mapped[date] = mapped_column(Date, default=date.today)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class DayClosing(Base):
    __tablename__ = "day_closings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    business_date: Mapped[date] = mapped_column(Date)
    opening_cash: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    system_cash: Mapped[float] = mapped_column(Numeric(12, 2))
    cash_expenses: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    physical_cash: Mapped[float] = mapped_column(Numeric(12, 2))
    difference: Mapped[float] = mapped_column(Numeric(12, 2))
    notes: Mapped[str] = mapped_column(String(300), default="")
    closed_by: Mapped[uuid.UUID] = mapped_column(Uuid)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    __table_args__ = (UniqueConstraint("outlet_id", "business_date"),)


class OutletState(Base):
    __tablename__ = "outlet_states"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    key: Mapped[str] = mapped_column(String(40))
    data: Mapped[dict | list] = mapped_column(JSON, default=list)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now, onupdate=now)
    __table_args__ = (UniqueConstraint("outlet_id", "key"),)


class CostType(str, enum.Enum):
    COGS = "COGS"
    OPEX = "OPEX"


class BaseUnit(str, enum.Enum):
    g = "g"
    ml = "ml"
    pcs = "pcs"


class BillPaymentMode(str, enum.Enum):
    CASH = "CASH"
    UPI = "UPI"
    BANK = "BANK"
    CREDIT = "CREDIT"


class BillStatus(str, enum.Enum):
    DRAFT = "DRAFT"
    APPROVED = "APPROVED"
    ARCHIVED = "ARCHIVED"


class BillSource(str, enum.Enum):
    OCR_UPLOAD = "OCR_UPLOAD"
    MANUAL = "MANUAL"
    RECURRING = "RECURRING"


class Vendor(Base):
    __tablename__ = "vendors"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    name: Mapped[str] = mapped_column(String(160))
    default_cost_type: Mapped[CostType] = mapped_column(Enum(CostType), default=CostType.COGS)
    default_category: Mapped[str] = mapped_column(String(60), default="Dairy")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    __table_args__ = (UniqueConstraint("outlet_id", "name"),)


class MasterItem(Base):
    __tablename__ = "master_items"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    name: Mapped[str] = mapped_column(String(160))
    base_unit: Mapped[BaseUnit] = mapped_column(Enum(BaseUnit), default=BaseUnit.g)
    current_stock_qty: Mapped[float] = mapped_column(Numeric(14, 3), default=0)
    latest_unit_cost: Mapped[float] = mapped_column(Numeric(12, 4), default=0)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now, onupdate=now)
    __table_args__ = (UniqueConstraint("outlet_id", "name"),)


class VendorItemAlias(Base):
    __tablename__ = "vendor_item_aliases"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    vendor_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("vendors.id"), index=True)
    raw_bill_text: Mapped[str] = mapped_column(String(240))  # normalized lowercase
    master_item_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("master_items.id"))
    unit_multiplier: Mapped[float] = mapped_column(Numeric(12, 4), default=1)
    __table_args__ = (UniqueConstraint("vendor_id", "raw_bill_text"),)


class Bill(Base):
    __tablename__ = "bills"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    vendor_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("vendors.id"), nullable=True, index=True)
    vendor_name_raw: Mapped[str] = mapped_column(String(160), default="")
    bill_date: Mapped[date] = mapped_column(Date, default=date.today, index=True)
    invoice_number: Mapped[str] = mapped_column(String(80), default="")
    cost_type: Mapped[CostType] = mapped_column(Enum(CostType), default=CostType.COGS)
    category: Mapped[str] = mapped_column(String(60), default="Other")
    subtotal: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    tax_amount: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    total_amount: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    payment_mode: Mapped[BillPaymentMode] = mapped_column(Enum(BillPaymentMode), default=BillPaymentMode.CASH)
    image_url: Mapped[str] = mapped_column(Text, default="")
    storage_provider: Mapped[str] = mapped_column(String(20), default="local")
    object_key: Mapped[str] = mapped_column(String(300), default="")
    status: Mapped[BillStatus] = mapped_column(Enum(BillStatus), default=BillStatus.DRAFT, index=True)
    entry_source: Mapped[BillSource] = mapped_column(Enum(BillSource), default=BillSource.MANUAL)
    has_math_mismatch: Mapped[bool] = mapped_column(Boolean, default=False)
    is_duplicate: Mapped[bool] = mapped_column(Boolean, default=False)
    notes: Mapped[str] = mapped_column(String(400), default="")
    created_by: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    line_items: Mapped[list["BillLineItem"]] = relationship(back_populates="bill", cascade="all, delete-orphan")
    __table_args__ = (Index("ix_bills_outlet_date", "outlet_id", "bill_date"),)


class BillLineItem(Base):
    __tablename__ = "bill_line_items"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    bill_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("bills.id"), index=True)
    raw_text: Mapped[str] = mapped_column(String(240))
    master_item_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("master_items.id"), nullable=True)
    quantity: Mapped[float] = mapped_column(Numeric(12, 3), default=1)
    unit: Mapped[str] = mapped_column(String(30), default="pcs")
    unit_price: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    line_total: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    unit_multiplier: Mapped[float] = mapped_column(Numeric(12, 4), default=1)
    confidence_score: Mapped[float] = mapped_column(Numeric(4, 3), default=1.0)
    bill: Mapped[Bill] = relationship(back_populates="line_items")


class RecurringExpense(Base):
    __tablename__ = "recurring_expenses"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    outlet_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("outlets.id"), index=True)
    title: Mapped[str] = mapped_column(String(160))
    cost_type: Mapped[CostType] = mapped_column(Enum(CostType), default=CostType.OPEX)
    category: Mapped[str] = mapped_column(String(60), default="Rent")
    amount: Mapped[float] = mapped_column(Numeric(12, 2))
    day_of_month: Mapped[int] = mapped_column(Integer, default=1)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    last_generated_month: Mapped[str] = mapped_column(String(7), default="")  # YYYY-MM


class OtpCode(Base):
    """One-time codes for email verification, password reset and phone login (HMAC-hashed, never stored raw)."""
    __tablename__ = "otp_codes"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    identifier: Mapped[str] = mapped_column(String(200), index=True)   # email or E.164 phone
    purpose: Mapped[str] = mapped_column(String(20))                    # verify | reset | login
    code_hash: Mapped[str] = mapped_column(String(64))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    consumed: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class RefreshToken(Base):
    """Opaque rotating refresh tokens (only a SHA-256 hash is stored)."""
    __tablename__ = "refresh_tokens"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=new_id)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
