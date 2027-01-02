"""Create initial SUPER_ADMIN + Urban Crave outlet. Usage: python -m scripts.seed"""
from datetime import date, timedelta

from sqlalchemy import select

from app.config import settings
from app.db import Base, SessionLocal, engine
from app.models import Category, DiningTable, MenuItem, Organization, Outlet, Role, SubStatus, User
from app.security import hash_password, hash_pin


def ensure_columns() -> None:
    """Tiny forward-only migration so existing dev databases pick up new auth columns without a reset."""
    from sqlalchemy import inspect, text

    insp = inspect(engine)
    if "users" not in insp.get_table_names():
        return
    cols = {c["name"] for c in insp.get_columns("users")}
    wanted = [
        ("email", "VARCHAR(200)"), ("auth_provider", "VARCHAR(20) DEFAULT 'pin'"), ("phone", "VARCHAR(20)"),
        ("email_verified", "BOOLEAN DEFAULT FALSE"), ("password_hash", "VARCHAR(100)"),
        ("must_change_password", "BOOLEAN DEFAULT FALSE"), ("created_at", "TIMESTAMP WITH TIME ZONE" if engine.dialect.name == "sqlite" else "TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP"),
    ]
    with engine.begin() as conn:
        if engine.dialect.name == "postgresql":
            for val in ("CUSTOMER", "CAFE_ADMIN"):
                conn.execute(text(f"ALTER TYPE role ADD VALUE IF NOT EXISTS '{val}'"))
            conn.execute(text("ALTER TYPE billstatus ADD VALUE IF NOT EXISTS 'ARCHIVED'"))
        for name, ddl in wanted:
            if name not in cols:
                conn.execute(text(f"ALTER TABLE users ADD COLUMN {name} {ddl}"))
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS ix_users_email_u ON users(email)"))
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS ix_users_phone_u ON users(phone)"))
        conn.execute(text("UPDATE users SET email_verified = TRUE WHERE (auth_provider IS NULL OR auth_provider IN ('pin','google')) AND (email_verified IS NULL OR email_verified = FALSE)"))
        for tbl, col, ddl in [
            ("outlets", "city", "VARCHAR(100) DEFAULT ''"),
            ("outlets", "owner_email", "VARCHAR(200) DEFAULT ''"),
            ("menu_items", "description", "TEXT DEFAULT ''"),
            ("menu_items", "storage_provider", "VARCHAR(20) DEFAULT 'local'"),
            ("menu_items", "object_key", "VARCHAR(300) DEFAULT ''"),
            ("bills", "storage_provider", "VARCHAR(20) DEFAULT 'local'"),
            ("bills", "object_key", "VARCHAR(300) DEFAULT ''"),
            ("kots", "status", "VARCHAR(20) DEFAULT 'PENDING'"),
            ("orders", "payment_method", "VARCHAR(20) DEFAULT ''"),
            ("orders", "delivery_address", "VARCHAR(400) DEFAULT ''"),
            ("orders", "upi_ref", "VARCHAR(100) DEFAULT ''"),
            ("users", "profile_data", "JSON DEFAULT '{}'"),
        ]:
            if tbl in insp.get_table_names() and col not in {c["name"] for c in insp.get_columns(tbl)}:
                conn.execute(text(f"ALTER TABLE {tbl} ADD COLUMN {col} {ddl}"))
        if engine.dialect.name == "postgresql":
            for tbl in ("bills", "menu_items"):
                if tbl in insp.get_table_names():
                    conn.execute(text(f"ALTER TABLE {tbl} ALTER COLUMN image_url TYPE TEXT"))


def seed_initial_data() -> None:
    ensure_columns()
    Base.metadata.create_all(engine)
    with SessionLocal() as db:
        sa_email = settings.super_admin_email.strip().lower()
        sa = db.scalar(select(User).where((User.email == sa_email) | (User.username == "admin")))
        if not sa:
            db.add(User(
                name="Platform Super Admin",
                username="admin",
                email=sa_email,
                email_verified=True,
                auth_provider="password",
                password_hash=hash_password(settings.super_admin_password),
                pin_hash=hash_pin("123456"),
                role=Role.SUPER_ADMIN,
            ))
        elif not sa.password_hash:
            sa.email = sa_email
            sa.password_hash = hash_password(settings.super_admin_password)
            sa.email_verified = True

        # Seed the sole cafe outlet: urban-crave
        if not db.scalar(select(Outlet).where(Outlet.slug == "urban-crave")):
            org = Organization(name="Urban Crave Hospitality")
            db.add(org)
            db.flush()
            o = Outlet(
                org_id=org.id,
                name="Urban Crave",
                slug="urban-crave",
                owner_email="owner@urbancrave.in",
                address="The Kitchen · Continental · Italian · Chinese",
                phone="+91 98765 43210",
                upi_id="urbancrave@upi",
                paper_width=80,
                default_gst_rate=5,
                subscription_status=SubStatus.ACTIVE,
                subscription_expires_on=date.today() + timedelta(days=365),
            )
            db.add(o)
            db.flush()

            db.add(User(outlet_id=o.id, name="Owner", username="owner", email="owner@urbancrave.in", email_verified=True, auth_provider="password", password_hash=hash_password("Cafe@1234"), pin_hash=hash_pin("1234"), role=Role.OWNER))
            db.add(User(outlet_id=o.id, name="Cashier", username="cashier", email_verified=True, pin_hash=hash_pin("2222"), role=Role.CASHIER))
            db.add(User(outlet_id=o.id, name="Captain", username="captain", email_verified=True, pin_hash=hash_pin("3333"), role=Role.CAPTAIN))
            db.add(User(outlet_id=o.id, name="Kitchen Chef", username="kitchen", email_verified=True, pin_hash=hash_pin("4444"), role=Role.KITCHEN))

            from scripts.seed_cafe_wheat_menu import CAFE_WHEAT_MENU
            for sort_idx, (cat_name, color, items) in enumerate(CAFE_WHEAT_MENU, start=1):
                cat = Category(outlet_id=o.id, name=cat_name, color=color, sort=sort_idx)
                db.add(cat)
                db.flush()
                for shortcode, name, is_veg, price, variants in items:
                    db.add(
                        MenuItem(
                            outlet_id=o.id,
                            category_id=cat.id,
                            name=name,
                            shortcode=shortcode,
                            is_veg=is_veg,
                            price=price,
                            variants=variants,
                            addons=[],
                            image_url="",
                            available=True,
                        )
                    )
            o.ui_settings = {"artisan_menu_v1_seeded": True}
            for i in range(1, 9):
                db.add(DiningTable(outlet_id=o.id, label=f"T{i}", section="Main" if i <= 5 else "Patio", seats=4))
            db.flush()

        # Migrate & remove legacy cafe-wheat outlet so only urban-crave remains
        cw = db.scalar(select(Outlet).where(Outlet.slug == "cafe-wheat"))
        uc = db.scalar(select(Outlet).where(Outlet.slug == "urban-crave"))
        if cw and uc:
            from sqlalchemy import delete, update
            from app.models import (
                Bill, BillLineItem, DayClosing, Expense, Kot, MasterItem,
                Order, OrderItem, OutletState, RecurringExpense, Vendor,
                VendorItemAlias, VoidLog,
            )

            # Carry over custom UPI ID and delivery settings from cafe-wheat if set
            if cw.upi_id and cw.upi_id != "cafewheat@upi" and (not uc.upi_id or uc.upi_id == "urbancrave@upi"):
                uc.upi_id = cw.upi_id
            cw_ui = {k: v for k, v in (cw.ui_settings or {}).items() if k != "artisan_menu_v1_seeded"}
            if cw_ui:
                merged_ui = dict(cw_ui)
                merged_ui.update(uc.ui_settings or {})
                uc.ui_settings = merged_ui

            # Shift all users (so existing admin/staff/customer logins land in Urban Crave)
            for u in db.scalars(select(User).where(User.outlet_id == cw.id)):
                u.outlet_id = uc.id
                if u.name and "Cafe Wheat" in u.name:
                    u.name = u.name.replace("Cafe Wheat", "Urban Crave")

            # Shift historical orders & financial records to urban-crave, detaching old cw tables/items
            cw_table_ids = list(db.scalars(select(DiningTable.id).where(DiningTable.outlet_id == cw.id)))
            cw_item_ids = list(db.scalars(select(MenuItem.id).where(MenuItem.outlet_id == cw.id)))
            if cw_table_ids:
                db.execute(update(Order).where(Order.table_id.in_(cw_table_ids)).values(table_id=None))
            if cw_item_ids:
                db.execute(update(OrderItem).where(OrderItem.menu_item_id.in_(cw_item_ids)).values(menu_item_id=None))
            for model_cls in (Order, OrderItem, Kot, VoidLog, Expense, Vendor, MasterItem, VendorItemAlias, Bill, BillLineItem, RecurringExpense):
                db.execute(update(model_cls).where(model_cls.outlet_id == cw.id).values(outlet_id=uc.id))

            # Cleanly delete cafe-wheat's tables, items, categories, states, closings, and the outlet itself
            for model_cls in (DiningTable, MenuItem, Category, OutletState, DayClosing):
                db.execute(delete(model_cls).where(model_cls.outlet_id == cw.id))
            db.delete(cw)
            db.flush()

        # One-time automatic menu seed for urban-crave on existing Render/production DBs
        if uc and not (uc.ui_settings or {}).get("artisan_menu_v1_seeded"):
            from scripts.seed_cafe_wheat_menu import _apply_menu_to_outlet
            _apply_menu_to_outlet(db, uc)

        # Backfill descriptions from ARTISAN PIZZAS.docx for any item whose description is still empty
        if uc:
            from scripts.seed_cafe_wheat_menu import CAFE_WHEAT_DESCRIPTIONS
            for item in db.scalars(select(MenuItem).where(MenuItem.outlet_id == uc.id)):
                if not (item.description or "").strip() and item.name in CAFE_WHEAT_DESCRIPTIONS:
                    item.description = CAFE_WHEAT_DESCRIPTIONS[item.name]

        db.commit()


if __name__ == "__main__":
    seed_initial_data()
    print("Seeded Urban Crave. admin/123456, owner/1234, cashier/2222, captain/3333 -> /urban-crave")
