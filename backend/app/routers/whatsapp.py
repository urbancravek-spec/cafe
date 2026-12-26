"""Meta WhatsApp Cloud API webhook: interactive food ordering + table booking inside WhatsApp chat."""
import hashlib
import hmac
import time
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import settings
from ..db import get_db
from ..models import Category, MenuItem, Order, OrderItem, OrderStatus, OrderType, Outlet, OutletState
from ..services.gst import compute_totals
from ..services.hub import hub
from ..services.whatsapp import send_buttons, send_list, send_order_link, send_text

router = APIRouter(prefix="/webhooks/whatsapp", tags=["whatsapp"])

# Per-(outlet_id, customer_phone) conversational state (expires after 30 min idle)
_sessions: dict[tuple, dict] = {}
SESSION_TTL = 1800

IST = timezone(timedelta(hours=5, minutes=30))
TIME_SLOTS = [
    ("12:00", "12:00 PM"),
    ("13:00", "1:00 PM"),
    ("14:00", "2:00 PM"),
    ("18:00", "6:00 PM"),
    ("19:00", "7:00 PM"),
    ("20:00", "8:00 PM"),
    ("21:00", "9:00 PM"),
    ("22:00", "10:00 PM"),
]


def _get_sess(key: tuple) -> dict:
    s = _sessions.get(key)
    now_ts = time.time()
    if not s or now_ts - s.get("ts", 0) > SESSION_TTL:
        s = {"step": "idle", "cart": {}, "booking": {}, "ts": now_ts}
        _sessions[key] = s
    else:
        s["ts"] = now_ts
    return s


def _cart_summary(cart: dict[str, dict]) -> tuple[str, float, int]:
    lines = []
    sub = 0.0
    qty_total = 0
    for item in cart.values():
        line_total = item["price"] * item["qty"]
        sub += line_total
        qty_total += item["qty"]
        lines.append(f"• {item['qty']}× {item['name']} — ₹{int(round(line_total))}")
    return "\n".join(lines), sub, qty_total


async def _send_welcome(pnid: str, to: str, outlet: Outlet, guest_name: str):
    greeting = f"Hi {guest_name}! " if guest_name else "Hi! "
    await send_buttons(
        pnid,
        to,
        f"{greeting}Welcome to *{outlet.name}* 🍕☕\nHow can we help you today?",
        [
            ("act:order", "🍽️ Order Food"),
            ("act:book", "📅 Book a Table"),
            ("act:web", "🌐 Open Menu"),
        ],
        header=outlet.name,
        footer="Reply 'hi' anytime to restart",
    )


async def _send_categories(db: Session, pnid: str, to: str, outlet: Outlet):
    cats = list(
        db.scalars(
            select(Category)
            .where(Category.outlet_id == outlet.id)
            .order_by(Category.sort, Category.name)
        )
    )
    if not cats:
        await send_text(pnid, to, f"Our menu is being updated. Visit {settings.public_web_url.rstrip('/')}/#/menu")
        return
    rows = [
        {"id": f"cat:{c.id}:0", "title": c.name[:24], "description": "Tap to view dishes"}
        for c in cats[:10]
    ]
    await send_list(
        pnid,
        to,
        "Choose a category to browse our fresh dishes:",
        "View Categories",
        [{"title": "Menu Categories", "rows": rows}],
        header=f"{outlet.name} Menu",
    )


async def _send_category_items(db: Session, pnid: str, to: str, outlet: Outlet, cat_id: str, page: int = 0):
    try:
        cid = uuid.UUID(cat_id)
    except ValueError:
        await _send_categories(db, pnid, to, outlet)
        return
    cat = db.get(Category, cid)
    items = list(
        db.scalars(
            select(MenuItem)
            .where(MenuItem.outlet_id == outlet.id, MenuItem.category_id == cid, MenuItem.available.is_(True))
            .order_by(MenuItem.name)
        )
    )
    if not items:
        await send_text(pnid, to, "No dishes available in this category right now.")
        await _send_categories(db, pnid, to, outlet)
        return

    page_size = 9 if len(items) > 10 else 10
    start = page * page_size
    chunk = items[start : start + page_size]
    rows = []
    for it in chunk:
        veg_dot = "🟢" if it.is_veg else "🔴"
        desc = (it.description or "Freshly prepared")[:60]
        rows.append({
            "id": f"add:{it.id}",
            "title": f"{veg_dot} {it.name}"[:24],
            "description": f"₹{int(round(float(it.price)))} · {desc}"[:72],
        })
    if start + page_size < len(items):
        rows.append({
            "id": f"cat:{cat_id}:{page + 1}",
            "title": "➡️ More dishes…",
            "description": f"View remaining {len(items) - (start + page_size)} items",
        })
    await send_list(
        pnid,
        to,
        f"Select a dish from *{cat.name if cat else 'Menu'}* to add to your basket:",
        "Select Dish",
        [{"title": (cat.name if cat else "Dishes")[:24], "rows": rows}],
        header=cat.name if cat else outlet.name,
    )


async def _send_cart_actions(pnid: str, to: str, sess: dict, added_name: str = ""):
    summary, sub, qty = _cart_summary(sess["cart"])
    prefix = f"Added *{added_name}*! ✅\n\n" if added_name else ""
    body = f"{prefix}*Your Basket ({qty} {'item' if qty == 1 else 'items'}):*\n{summary}\n\nSubtotal: *₹{int(round(sub))}* (+ GST)"
    await send_buttons(
        pnid,
        to,
        body,
        [
            ("act:order", "➕ Add More"),
            ("act:checkout", f"✅ Checkout ₹{int(round(sub))}"[:20]),
            ("act:clear", "🗑️ Clear Cart"),
        ],
    )


async def _finalize_wa_order(
    db: Session,
    pnid: str,
    to: str,
    outlet: Outlet,
    sess: dict,
    guest_name: str,
    payment_method: str,
):
    cart = sess.get("cart") or {}
    if not cart:
        await _send_welcome(pnid, to, outlet, guest_name)
        return

    order_type_str = sess.get("order_type", "TAKEAWAY")
    order_type = OrderType[order_type_str] if order_type_str in OrderType.__members__ else OrderType.TAKEAWAY
    delivery_address = sess.get("delivery_address", "")

    order_items: list[OrderItem] = []
    calc_lines = []
    for item_id_str, entry in cart.items():
        mi = db.get(MenuItem, uuid.UUID(item_id_str))
        if not mi or mi.outlet_id != outlet.id or not mi.available:
            continue
        unit_price = float(mi.price)
        tax_rate = float(mi.tax_rate) if mi.tax_rate is not None else float(outlet.default_gst_rate or 5)
        calc_lines.append({"unit_price": unit_price, "qty": entry["qty"], "tax_rate": tax_rate})
        order_items.append(
            OrderItem(
                id=uuid.uuid4(),
                outlet_id=outlet.id,
                menu_item_id=mi.id,
                name=mi.name,
                qty=entry["qty"],
                unit_price=unit_price,
                tax_rate=tax_rate,
            )
        )

    if not order_items:
        await send_text(pnid, to, "Sorry, those items are no longer available. Reply *hi* to browse the menu.")
        sess["cart"] = {}
        sess["step"] = "idle"
        return

    totals = compute_totals(calc_lines)
    order = Order(
        id=uuid.uuid4(),
        outlet_id=outlet.id,
        order_type=order_type,
        source="WHATSAPP",
        status=OrderStatus.PENDING_ACCEPT,
        customer_name=guest_name or f"WhatsApp {to[-4:]}",
        customer_phone=f"+{to}" if not to.startswith("+") else to,
        payment_method=payment_method,
        delivery_address=delivery_address,
        subtotal=totals["subtotal"],
        discount_amount=0,
        tax_amount=totals["tax"],
        total=totals["total"],
        items=order_items,
    )
    db.add(order)
    db.commit()

    await hub.emit(outlet.id, "order.incoming", {
        "id": str(order.id),
        "customer_name": order.customer_name,
        "total": float(order.total),
        "source": "WHATSAPP",
    })

    summary, _, _ = _cart_summary(cart)
    short_id = str(order.id)[:8].upper()
    total_int = int(round(float(order.total)))
    msg = (
        f"🎉 *Order Received! (#{short_id})*\n\n"
        f"{summary}\n"
        f"GST: ₹{int(round(float(order.tax_amount)))}\n"
        f"*Total: ₹{total_int}*\n"
        f"Type: *{order_type.value.replace('_', ' ').title()}*"
    )
    if delivery_address:
        msg += f"\nAddress: {delivery_address}"

    if payment_method == "UPI" and (outlet.upi_id or "").strip():
        upi_id = outlet.upi_id.strip()
        upi_uri = (
            f"upi://pay?pa={quote(upi_id)}&pn={quote(outlet.name)}"
            f"&am={total_int}&cu=INR&tn={quote(f'Order {short_id}')}"
        )
        msg += (
            f"\n\n📱 *Pay ₹{total_int} via UPI:*\n"
            f"UPI ID: `{upi_id}`\n"
            f"Pay Link: {upi_uri}\n\n"
            "Our cashier has received your order and will confirm shortly!"
        )
    else:
        msg += "\n\n💵 *Cash / Pay at Cafe* — Our cashier has received your order and will confirm shortly!"

    await send_text(pnid, to, msg)
    sess["cart"] = {}
    sess["step"] = "idle"
    sess.pop("order_type", None)
    sess.pop("delivery_address", None)


async def _send_booking_dates(pnid: str, to: str, outlet: Outlet):
    now_ist = datetime.now(IST)
    d0 = now_ist.date()
    d1 = d0 + timedelta(days=1)
    d2 = d0 + timedelta(days=2)
    await send_buttons(
        pnid,
        to,
        f"📅 *Book a Table at {outlet.name}*\nWhich day would you like to visit?",
        [
            (f"bdate:{d0.isoformat()}", f"Today ({d0.strftime('%d %b')})"[:20]),
            (f"bdate:{d1.isoformat()}", f"Tomorrow ({d1.strftime('%d %b')})"[:20]),
            (f"bdate:{d2.isoformat()}", d2.strftime("%a, %d %b")[:20]),
        ],
    )


async def _send_booking_times(pnid: str, to: str, date_iso: str):
    rows = [
        {"id": f"btime:{val}", "title": label, "description": f"Reserve for {date_iso}"}
        for val, label in TIME_SLOTS
    ]
    await send_list(
        pnid,
        to,
        f"Select your preferred time on *{date_iso}*:",
        "Choose Time",
        [{"title": "Available Time Slots", "rows": rows}],
    )


async def _send_booking_guests(pnid: str, to: str, date_iso: str, time_val: str):
    rows = [
        {"id": f"bguests:{n}", "title": f"{n} Guests" if n < 8 else "8+ Guests", "description": f"{date_iso} at {time_val}"}
        for n in (2, 3, 4, 5, 6, 8)
    ]
    await send_list(
        pnid,
        to,
        "How many guests will be joining?",
        "Party Size",
        [{"title": "Number of Guests", "rows": rows}],
    )


async def _finalize_wa_booking(
    db: Session,
    pnid: str,
    to: str,
    outlet: Outlet,
    sess: dict,
    guest_name: str,
    party_size: int,
):
    booking = sess.get("booking") or {}
    date_iso = booking.get("date") or datetime.now(IST).date().isoformat()
    time_val = booking.get("time") or "19:00"
    res_id = f"res-wa-{uuid.uuid4().hex[:8]}"
    new_res = {
        "id": res_id,
        "guestName": guest_name or f"WhatsApp Guest {to[-4:]}",
        "phone": f"+{to}" if not to.startswith("+") else to,
        "partySize": party_size,
        "date": date_iso,
        "time": time_val,
        "durationMin": 90,
        "tableId": None,
        "status": "confirmed",
        "notes": "Booked directly via WhatsApp",
        "customerId": None,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "arrivedAt": None,
        "seatedAt": None,
        "orderId": None,
    }

    state_row = db.scalar(
        select(OutletState).where(OutletState.outlet_id == outlet.id, OutletState.key == "reservations")
    )
    if state_row:
        existing = state_row.data if isinstance(state_row.data, list) else []
        state_row.data = [*existing, new_res]
    else:
        db.add(OutletState(outlet_id=outlet.id, key="reservations", data=[new_res]))
    db.commit()

    await hub.emit(outlet.id, "state.updated", {"key": "reservations"})

    time_label = next((lbl for v, lbl in TIME_SLOTS if v == time_val), time_val)
    await send_text(
        pnid,
        to,
        f"✅ *Table Reserved at {outlet.name}!*\n\n"
        f"• Name: {new_res['guestName']}\n"
        f"• Date: *{date_iso}*\n"
        f"• Time: *{time_label}*\n"
        f"• Guests: *{party_size}*\n\n"
        "We look forward to hosting you! Reply *hi* anytime to order food or make another booking.",
    )
    sess["booking"] = {}
    sess["step"] = "idle"


@router.get("")
def verify(request: Request):
    q = request.query_params
    if q.get("hub.mode") == "subscribe" and q.get("hub.verify_token") == settings.wa_verify_token:
        return Response(q.get("hub.challenge", ""), media_type="text/plain")
    raise HTTPException(403, "Bad verify token")


@router.post("")
async def incoming(request: Request, db: Session = Depends(get_db)):
    raw = await request.body()
    if settings.wa_app_secret:
        sig = request.headers.get("x-hub-signature-256", "")
        want = "sha256=" + hmac.new(settings.wa_app_secret.encode(), raw, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, want):
            raise HTTPException(403, "Bad signature")
    body = await request.json()
    for entry in body.get("entry", []):
        for ch in entry.get("changes", []):
            v = ch.get("value", {})
            pnid = v.get("metadata", {}).get("phone_number_id", "")
            outlet = db.scalar(select(Outlet).where(Outlet.wa_phone_number_id == pnid))
            if not outlet and settings.wa_phone_number_id and pnid == settings.wa_phone_number_id:
                outlet = db.scalar(select(Outlet).where(Outlet.slug == "urban-crave"))
            if not outlet:
                continue

            contacts = {c.get("wa_id"): c.get("profile", {}).get("name", "") for c in v.get("contacts", [])}
            for m in v.get("messages", []):
                sender = m.get("from", "")
                if not sender:
                    continue
                guest_name = contacts.get(sender, "")
                sess = _get_sess((outlet.id, sender))
                mtype = m.get("type", "")

                # Extract interactive reply ID or plain text
                action_id = ""
                text_body = ""
                if mtype == "interactive":
                    inter = m.get("interactive", {})
                    action_id = (
                        inter.get("button_reply", {}).get("id")
                        or inter.get("list_reply", {}).get("id")
                        or ""
                    )
                elif mtype == "text":
                    text_body = (m.get("text", {}).get("body") or "").strip()

                # Reset keywords
                if text_body.lower() in ("hi", "hello", "hey", "menu", "start", "cancel", "reset"):
                    sess["step"] = "idle"
                    await _send_welcome(pnid, sender, outlet, guest_name)
                    continue

                # Handle Delivery address text input
                if sess.get("step") == "await_address" and text_body:
                    sess["delivery_address"] = text_body[:380]
                    sess["step"] = "await_payment"
                    await send_buttons(
                        pnid,
                        sender,
                        "How would you like to pay?",
                        [
                            ("pay:UPI", "📱 Pay via UPI"),
                            ("pay:COD", "💵 Cash on Delivery"),
                        ],
                    )
                    continue

                # Interactive actions
                if action_id == "act:web":
                    await send_order_link(outlet, sender)
                elif action_id == "act:order":
                    sess["step"] = "ordering"
                    await _send_categories(db, pnid, sender, outlet)
                elif action_id == "act:clear":
                    sess["cart"] = {}
                    sess["step"] = "idle"
                    await send_text(pnid, sender, "🗑️ Cart cleared.")
                    await _send_welcome(pnid, sender, outlet, guest_name)
                elif action_id.startswith("cat:"):
                    parts = action_id.split(":")
                    cat_id = parts[1] if len(parts) > 1 else ""
                    page = int(parts[2]) if len(parts) > 2 and parts[2].isdigit() else 0
                    await _send_category_items(db, pnid, sender, outlet, cat_id, page)
                elif action_id.startswith("add:"):
                    item_id = action_id.split(":", 1)[1]
                    try:
                        mi = db.get(MenuItem, uuid.UUID(item_id))
                    except ValueError:
                        mi = None
                    if mi and mi.outlet_id == outlet.id and mi.available:
                        cur = sess["cart"].get(item_id)
                        if cur:
                            cur["qty"] += 1
                        else:
                            sess["cart"][item_id] = {"name": mi.name, "price": float(mi.price), "qty": 1}
                        await _send_cart_actions(pnid, sender, sess, added_name=mi.name)
                    else:
                        await _send_categories(db, pnid, sender, outlet)
                elif action_id == "act:checkout":
                    if not sess.get("cart"):
                        await _send_categories(db, pnid, sender, outlet)
                    else:
                        sess["step"] = "await_order_type"
                        await send_buttons(
                            pnid,
                            sender,
                            "How would you like to receive your order?",
                            [
                                ("ord:DELIVERY", "🛵 Delivery"),
                                ("ord:TAKEAWAY", "🥡 Takeaway"),
                                ("ord:DINE_IN", "🍽️ Dine-In"),
                            ],
                        )
                elif action_id.startswith("ord:"):
                    otype = action_id.split(":", 1)[1]
                    sess["order_type"] = otype
                    if otype == "DELIVERY":
                        sess["step"] = "await_address"
                        await send_text(pnid, sender, "📍 Please reply with your *delivery address* (flat, street & landmark):")
                    else:
                        sess["delivery_address"] = ""
                        sess["step"] = "await_payment"
                        await send_buttons(
                            pnid,
                            sender,
                            "How would you like to pay?",
                            [
                                ("pay:UPI", "📱 Pay via UPI"),
                                ("pay:COD", "💵 Pay at Cafe"),
                            ],
                        )
                elif action_id.startswith("pay:"):
                    pm = action_id.split(":", 1)[1]
                    await _finalize_wa_order(db, pnid, sender, outlet, sess, guest_name, pm)
                elif action_id == "act:book":
                    sess["step"] = "booking"
                    sess["booking"] = {}
                    await _send_booking_dates(pnid, sender, outlet)
                elif action_id.startswith("bdate:"):
                    date_iso = action_id.split(":", 1)[1]
                    sess["booking"]["date"] = date_iso
                    await _send_booking_times(pnid, sender, date_iso)
                elif action_id.startswith("btime:"):
                    tval = action_id.split(":", 1)[1]
                    sess["booking"]["time"] = tval
                    await _send_booking_guests(pnid, sender, sess["booking"].get("date", ""), tval)
                elif action_id.startswith("bguests:"):
                    guests = int(action_id.split(":", 1)[1])
                    await _finalize_wa_booking(db, pnid, sender, outlet, sess, guest_name, guests)
                else:
                    # Any other message -> show welcome menu
                    await _send_welcome(pnid, sender, outlet, guest_name)

    return {"ok": True}  # always 200 so Meta doesn't retry-storm
