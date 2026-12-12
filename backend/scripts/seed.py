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
        ("must_change_password", "BOOLEAN DEFAULT FALSE"), ("created_at", "TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP"),
    ]
    with engine.begin() as conn:
        if engine.dialect.name == "postgresql":
            for val in ("CUSTOMER", "CAFE_ADMIN"):
                conn.execute(text(f"ALTER TYPE role ADD VALUE IF NOT EXISTS '{val}'"))
        for name, ddl in wanted:
            if name not in cols:
                conn.execute(text(f"ALTER TABLE users ADD COLUMN {name} {ddl}"))
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS ix_users_email_u ON users(email)"))
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS ix_users_phone_u ON users(phone)"))
        conn.execute(text("UPDATE users SET email_verified = TRUE WHERE (auth_provider IS NULL OR auth_provider IN ('pin','google')) AND (email_verified IS NULL OR email_verified = FALSE)"))
        for tbl, col, ddl in [
            ("outlets", "city", "VARCHAR(100) DEFAULT ''"),
            ("outlets", "owner_email", "VARCHAR(200) DEFAULT ''"),
            ("menu_items", "storage_provider", "VARCHAR(20) DEFAULT 'local'"),
            ("menu_items", "object_key", "VARCHAR(300) DEFAULT ''"),
            ("bills", "storage_provider", "VARCHAR(20) DEFAULT 'local'"),
            ("bills", "object_key", "VARCHAR(300) DEFAULT ''"),
            ("kots", "status", "VARCHAR(20) DEFAULT 'PENDING'"),
            ("orders", "payment_method", "VARCHAR(20) DEFAULT ''"),
            ("orders", "delivery_address", "VARCHAR(400) DEFAULT ''"),
            ("orders", "upi_ref", "VARCHAR(100) DEFAULT ''"),
        ]:
            if tbl in insp.get_table_names() and col not in {c["name"] for c in insp.get_columns(tbl)}:
                conn.execute(text(f"ALTER TABLE {tbl} ADD COLUMN {col} {ddl}"))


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

        # Seed default active client storefront cafe: cafe-wheat
        if not db.scalar(select(Outlet).where(Outlet.slug == "cafe-wheat")):
            cw_org = Organization(name="Cafe Wheat Hospitality")
            db.add(cw_org)
            db.flush()
            cw = Outlet(
                org_id=cw_org.id,
                name="Cafe Wheat · Urban Crave",
                slug="cafe-wheat",
                owner_email="admin@cafe-wheat.in",
                city="Bengaluru",
                address="Indiranagar 100ft Rd · Wood-Fired Kitchen & Cafe",
                phone="+91 98765 43210",
                upi_id="cafewheat@upi",
                paper_width=80,
                default_gst_rate=5,
                subscription_status=SubStatus.ACTIVE,
                subscription_expires_on=date.today() + timedelta(days=365),
            )
            db.add(cw)
            db.flush()

            db.add_all([
                User(outlet_id=cw.id, name="Cafe Wheat Admin", username="cw_admin", email="admin@cafe-wheat.in",
                     email_verified=True, auth_provider="password", password_hash=hash_password("Cafe@1234"),
                     pin_hash=hash_pin("1234"), role=Role.CAFE_ADMIN),
                User(outlet_id=cw.id, name="Cafe Wheat Cashier", username="cw_cashier", email="cashier@cafe-wheat.in",
                     email_verified=True, auth_provider="password", password_hash=hash_password("Cashier@1234"),
                     pin_hash=hash_pin("2222"), role=Role.CASHIER),
                User(outlet_id=cw.id, name="Cafe Wheat Chef", username="cw_kitchen", email="kitchen@cafe-wheat.in",
                     email_verified=True, auth_provider="password", password_hash=hash_password("Kitchen@1234"),
                     pin_hash=hash_pin("4444"), role=Role.KITCHEN),
            ])

            pizza_cat = Category(outlet_id=cw.id, name="Wood-Fired Pizza", color="#6E1414", sort=1)
            burgers_cat = Category(outlet_id=cw.id, name="Burgers & Sides", color="#8C2D19", sort=2)
            wok_cat = Category(outlet_id=cw.id, name="Wok & Noodles", color="#1F3A2E", sort=3)
            db.add_all([pizza_cat, burgers_cat, wok_cat])
            db.flush()

            db.add_all([
                MenuItem(outlet_id=cw.id, category_id=pizza_cat.id, name="Wood-Fired Pepperoni Pizza", shortcode="WFP",
                         is_veg=False, price=349, image_url="/images/full-pizza.png"),
                MenuItem(outlet_id=cw.id, category_id=burgers_cat.id, name="Classic Cafe Smash Burger", shortcode="CSB",
                         is_veg=False, price=229, image_url="/images/burger.png"),
                MenuItem(outlet_id=cw.id, category_id=burgers_cat.id, name="Crispy Peri-Peri French Fries", shortcode="PPF",
                         is_veg=True, price=149, image_url="/images/fries.png"),
                MenuItem(outlet_id=cw.id, category_id=wok_cat.id, name="Wok-Tossed Veg Fried Rice", shortcode="WFR",
                         is_veg=True, price=219, image_url="/images/fried-rice.png"),
                MenuItem(outlet_id=cw.id, category_id=wok_cat.id, name="Street-Style Hakka Noodles", shortcode="SHN",
                         is_veg=True, price=209, image_url="/images/noodles.png"),
            ])
            for i in range(1, 9):
                db.add(DiningTable(outlet_id=cw.id, label=f"T{i}", section="Main Hall", seats=4, x=(i - 1) % 4, y=(i - 1) // 4))

        if not db.scalar(select(Outlet).where(Outlet.slug == "urban-crave")):
            org = Organization(name="Urban Crave Hospitality")
            db.add(org)
            db.flush()
            o = Outlet(
                org_id=org.id,
                name="Urban Crave",
                slug="urban-crave",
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

            db.add(User(outlet_id=o.id, name="Owner", username="owner", email="owner@urbancrave.in", email_verified=True, pin_hash=hash_pin("1234"), role=Role.OWNER))
            db.add(User(outlet_id=o.id, name="Cashier", username="cashier", email_verified=True, pin_hash=hash_pin("2222"), role=Role.CASHIER))
            db.add(User(outlet_id=o.id, name="Captain", username="captain", email_verified=True, pin_hash=hash_pin("3333"), role=Role.CAPTAIN))
            db.add(User(outlet_id=o.id, name="Kitchen Chef", username="kitchen", email_verified=True, pin_hash=hash_pin("4444"), role=Role.KITCHEN))

            continental = Category(outlet_id=o.id, name="Continental", color="#6E1414", sort=1)
            italian = Category(outlet_id=o.id, name="Italian", color="#B88635", sort=2)
            chinese = Category(outlet_id=o.id, name="Chinese", color="#8C2D19", sort=3)
            beverages = Category(outlet_id=o.id, name="Beverages", color="#4A3525", sort=4)
            db.add_all([continental, italian, chinese, beverages])
            db.flush()

            db.add_all([
                MenuItem(
                    outlet_id=o.id, category_id=continental.id, name="Herb Crusted Grilled Chicken",
                    shortcode="HGC", is_veg=False, price=420,
                    variants=[{"name": "Regular", "price": 420}, {"name": "Large", "price": 560}],
                    addons=[{"name": "Extra Garlic Mash", "price": 80}],
                ),
                MenuItem(
                    outlet_id=o.id, category_id=continental.id, name="Truffle Mushroom Crostini",
                    shortcode="TMC", is_veg=True, price=280,
                ),
                MenuItem(
                    outlet_id=o.id, category_id=italian.id, name="Wood-Fired Margherita",
                    shortcode="WFM", is_veg=True, price=360,
                    variants=[{"name": "Medium 10\"", "price": 360}, {"name": "Large 12\"", "price": 490}],
                    addons=[{"name": "Burrata", "price": 120}, {"name": "Extra Olives", "price": 50}],
                ),
                MenuItem(
                    outlet_id=o.id, category_id=italian.id, name="Hand-Rolled Tagliatelle Alfredo",
                    shortcode="HTA", is_veg=True, price=390,
                    addons=[{"name": "Grilled Chicken", "price": 110}],
                ),
                MenuItem(
                    outlet_id=o.id, category_id=chinese.id, name="Crispy Chilli Paneer",
                    shortcode="CCP", is_veg=True, price=310,
                ),
                MenuItem(
                    outlet_id=o.id, category_id=chinese.id, name="Schezwan Hakka Noodles",
                    shortcode="SHN", is_veg=True, price=290,
                    variants=[{"name": "Veg", "price": 290}, {"name": "Chicken", "price": 350}],
                ),
                MenuItem(
                    outlet_id=o.id, category_id=beverages.id, name="Artisan Cappuccino",
                    shortcode="ACP", is_veg=True, price=180,
                    variants=[{"name": "Regular", "price": 180}, {"name": "Large", "price": 220}],
                    addons=[{"name": "Oat Milk", "price": 45}],
                ),
                MenuItem(
                    outlet_id=o.id, category_id=beverages.id, name="Classic Masala Chai",
                    shortcode="MCH", is_veg=True, price=110,
                ),
            ])
            for i in range(1, 9):
                db.add(DiningTable(outlet_id=o.id, label=str(i), section="Main" if i <= 5 else "Patio", seats=4))

        db.commit()


if __name__ == "__main__":
    seed_initial_data()
    print("Seeded Urban Crave. admin/123456, owner/1234, cashier/2222, captain/3333 -> /urban-crave")
