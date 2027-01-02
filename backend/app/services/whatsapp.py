"""Meta WhatsApp Cloud API helpers."""
import logging
import time

import httpx

from ..config import settings
from ..models import Order, Outlet

log = logging.getLogger("whatsapp")
GRAPH = "https://graph.facebook.com/v21.0"

_http_client: httpx.AsyncClient | None = None
_sent_dedupe: dict[str, float] = {}


def _dedupe_claim(key: str, ttl_s: int = 1800) -> bool:
    """Return True if this notification key has not been sent within ttl_s; otherwise False (duplicate)."""
    now = time.monotonic()
    if len(_sent_dedupe) > 1000:
        expired = [k for k, exp in _sent_dedupe.items() if exp <= now]
        for k in expired:
            _sent_dedupe.pop(k, None)
    if _sent_dedupe.get(key, 0.0) > now:
        print(f"[WA] duplicate suppressed key={key}", flush=True)
        return False
    _sent_dedupe[key] = now + ttl_s
    return True


def _dedupe_release(key: str) -> None:
    _sent_dedupe.pop(key, None)


async def _send_template(phone_number_id: str, to: str, template_name: str, body_params: list[str]) -> bool:
    name = (template_name or "").strip()
    if not name:
        return False
    return await _post(phone_number_id, {
        "messaging_product": "whatsapp",
        "to": to,
        "type": "template",
        "template": {
            "name": name,
            "language": {"code": settings.wa_template_lang},
            "components": [
                {"type": "body", "parameters": [{"type": "text", "text": str(v)} for v in body_params]}
            ],
        },
    })


def _get_client() -> httpx.AsyncClient:
    """Reuse a single pooled AsyncClient so TCP/TLS to graph.facebook.com stays warm."""
    global _http_client
    if _http_client is None or _http_client.is_closed:
        _http_client = httpx.AsyncClient(
            timeout=10,
            limits=httpx.Limits(max_keepalive_connections=10, max_connections=20),
        )
    return _http_client


async def _post(phone_number_id: str, payload: dict) -> bool:
    token = (settings.wa_access_token or "").strip()
    pnid = (phone_number_id or "").strip()
    if not token or not pnid:
        print(f"[WA] send skipped: missing WA_ACCESS_TOKEN={bool(token)} or phone_number_id={pnid!r}", flush=True)
        log.warning("WA token or phone_number_id not configured; skipping %s", payload.get("type"))
        return False
    c = _get_client()
    r = await c.post(f"{GRAPH}/{pnid}/messages", json=payload,
                     headers={"Authorization": f"Bearer {token}"})
    if r.status_code >= 400:
        print(f"[WA] send failed status={r.status_code} to={payload.get('to')} body={r.text}", flush=True)
        log.error("WA send failed %s %s", r.status_code, r.text)
        return False
    print(f"[WA] send ok status={r.status_code} type={payload.get('type')} to={payload.get('to')}", flush=True)
    return True


def normalize_phone(p: str) -> str:
    d = "".join(ch for ch in p if ch.isdigit())
    if len(d) == 11 and d.startswith("0"):
        d = d[1:]
    return d if len(d) > 10 else "91" + d


async def send_text(phone_number_id: str, to: str, body: str) -> bool:
    return await _post(phone_number_id, {"messaging_product": "whatsapp", "to": to,
                                         "type": "text", "text": {"body": body, "preview_url": True}})


async def send_buttons(
    phone_number_id: str,
    to: str,
    body: str,
    buttons: list[tuple[str, str]],
    header: str = "",
    footer: str = "",
) -> bool:
    """Send up to 3 tappable quick-reply buttons (free inside 24h customer session)."""
    interactive: dict = {
        "type": "button",
        "body": {"text": body[:1024]},
        "action": {
            "buttons": [
                {"type": "reply", "reply": {"id": bid[:256], "title": title[:20]}}
                for bid, title in buttons[:3]
            ]
        },
    }
    if header:
        interactive["header"] = {"type": "text", "text": header[:60]}
    if footer:
        interactive["footer"] = {"text": footer[:60]}
    return await _post(phone_number_id, {
        "messaging_product": "whatsapp",
        "to": to,
        "type": "interactive",
        "interactive": interactive,
    })


async def send_list(
    phone_number_id: str,
    to: str,
    body: str,
    button_label: str,
    sections: list[dict],
    header: str = "",
    footer: str = "",
) -> bool:
    """Send a scrollable WhatsApp List Menu (max 10 rows total across sections)."""
    interactive: dict = {
        "type": "list",
        "body": {"text": body[:1024]},
        "action": {"button": button_label[:20], "sections": sections},
    }
    if header:
        interactive["header"] = {"type": "text", "text": header[:60]}
    if footer:
        interactive["footer"] = {"text": footer[:60]}
    return await _post(phone_number_id, {
        "messaging_product": "whatsapp",
        "to": to,
        "type": "interactive",
        "interactive": interactive,
    })


async def send_wa_otp(phone: str, code: str) -> bool:
    """Send a 6-digit login OTP via Meta WhatsApp Authentication template (with text fallback for sandbox)."""
    pnid = settings.wa_phone_number_id
    to = normalize_phone(phone)
    ok = await _post(pnid, {
        "messaging_product": "whatsapp",
        "to": to,
        "type": "template",
        "template": {
            "name": settings.wa_otp_template,
            "language": {"code": settings.wa_template_lang},
            "components": [
                {"type": "body", "parameters": [{"type": "text", "text": code}]},
                {"type": "button", "sub_type": "url", "index": "0", "parameters": [{"type": "text", "text": code}]},
            ],
        },
    })
    if not ok:
        ok = await send_text(
            pnid, to,
            f"Your Urban Crave sign-in code is {code}. It expires in 10 minutes. Do not share it with anyone.",
        )
    return ok


async def send_order_link(outlet: Outlet, to: str):
    link = f"{settings.public_web_url.rstrip('/')}/#/menu"
    await send_text(outlet.wa_phone_number_id or settings.wa_phone_number_id, to,
                    f"Welcome to {outlet.name}! 🍽️\nOrder fresh food here: {link}")


async def send_wa_confirmation(db, order: Order):
    """Utility template (pre-approved in Meta Business Manager): {{1}}=name {{2}}=order no {{3}}=total."""
    if not order.customer_phone or _is_wa_opted_out(db, order.customer_phone):
        return
    to = normalize_phone(order.customer_phone)
    dedupe_key = f"confirm:{order.id}:{to}"
    if not _dedupe_claim(dedupe_key, ttl_s=1800):
        return
    outlet = db.get(Outlet, order.outlet_id)
    pnid = (outlet.wa_phone_number_id if outlet else "") or settings.wa_phone_number_id
    ok = await _send_template(pnid, to, settings.wa_confirm_template, [
        order.customer_name or "Customer",
        str(order.id)[:8].upper(),
        f"{float(order.total):.2f}",
    ])
    if not ok:
        _dedupe_release(dedupe_key)


_wa_opted_out_tails: set[str] = set()


def set_wa_opt_out(phone: str, opted_out: bool) -> None:
    tail = "".join(ch for ch in (phone or "") if ch.isdigit())[-10:]
    if not tail:
        return
    if opted_out:
        _wa_opted_out_tails.add(tail)
    else:
        _wa_opted_out_tails.discard(tail)


def _is_wa_opted_out(db, phone: str) -> bool:
    tail = "".join(ch for ch in (phone or "") if ch.isdigit())[-10:]
    if tail and tail in _wa_opted_out_tails:
        return True
    from .identity import find_user_by_phone
    matched = find_user_by_phone(db, phone, include_profile_fallback=True, customer_only_fallback=True)
    return bool(matched and isinstance(matched.profile_data, dict) and matched.profile_data.get("whatsapp_opt_in") is False)


async def send_wa_order_rejected(db, order: Order, reason: str = "") -> bool:
    """Notify a customer (WhatsApp or Web) once when the cashier rejects their order."""
    if not order.customer_phone or _is_wa_opted_out(db, order.customer_phone):
        return False
    to = normalize_phone(order.customer_phone)
    dedupe_key = f"rejected:{order.id}:{to}"
    if not _dedupe_claim(dedupe_key, ttl_s=1800):
        return False
    outlet = db.get(Outlet, order.outlet_id)
    pnid = (outlet.wa_phone_number_id if outlet else "") or settings.wa_phone_number_id
    short_id = str(order.id)[:8].upper()
    cafe_name = outlet.name if outlet else "Urban Crave"
    clean_reason = reason.strip() if reason and reason.strip() else "Unavailable right now"
    ok = False
    if settings.wa_order_rejected_template:
        ok = await _send_template(pnid, to, settings.wa_order_rejected_template, [
            order.customer_name or "Customer",
            short_id,
            cafe_name,
            clean_reason,
        ])
    if not ok:
        reason_line = f"\nReason: {reason.strip()}" if reason and reason.strip() else ""
        body = (
            f"Sorry {order.customer_name or 'there'}, your order *#{short_id}* at "
            f"*{cafe_name}* could not be accepted right now.{reason_line}\n\n"
            "Please reply *hi* to modify your order or contact the cafe."
        )
        ok = await send_text(pnid, to, body)
    if not ok:
        _dedupe_release(dedupe_key)
    return ok


async def send_wa_order_ready(db, order: Order) -> bool:
    """Notify a customer (WhatsApp or Web) once when Kitchen marks their KOT READY."""
    if not order.customer_phone or _is_wa_opted_out(db, order.customer_phone):
        return False
    to = normalize_phone(order.customer_phone)
    dedupe_key = f"ready:{order.id}:{to}"
    if not _dedupe_claim(dedupe_key, ttl_s=1800):
        return False
    outlet = db.get(Outlet, order.outlet_id)
    pnid = (outlet.wa_phone_number_id if outlet else "") or settings.wa_phone_number_id
    short_id = str(order.id)[:8].upper()
    cafe_name = outlet.name if outlet else "Urban Crave"
    otype = order.order_type.value if hasattr(order.order_type, "value") else str(order.order_type)
    action = "out for delivery soon" if otype == "ONLINE" else "ready for pickup"
    ok = False
    if settings.wa_order_ready_template:
        ok = await _send_template(pnid, to, settings.wa_order_ready_template, [
            order.customer_name or "Customer",
            short_id,
            cafe_name,
            action,
        ])
    if not ok:
        body = (
            f"🍽️ *Order Ready! (#{short_id})*\n\n"
            f"Hi {order.customer_name or 'there'}, your order at *{cafe_name}* "
            f"is freshly prepared and {action}. Enjoy your meal!"
        )
        ok = await send_text(pnid, to, body)
    if not ok:
        _dedupe_release(dedupe_key)
    return ok


async def send_wa_table_assigned(
    db,
    outlet_id,
    phone: str,
    guest_name: str,
    table_label: str,
    date_iso: str = "",
    time_val: str = "",
    party_size: int | None = None,
    reservation_id: str = "",
) -> bool:
    """Notify a customer once on WhatsApp when POS assigns a table to their reservation."""
    if not phone or _is_wa_opted_out(db, phone):
        return False
    to = normalize_phone(phone)
    dedupe_key = f"table_assigned:{reservation_id or date_iso}:{time_val}:{table_label}:{to}"
    if not _dedupe_claim(dedupe_key, ttl_s=21600):
        return False
    outlet = db.get(Outlet, outlet_id)
    pnid = (outlet.wa_phone_number_id if outlet else "") or settings.wa_phone_number_id
    cafe_name = outlet.name if outlet else "Urban Crave"
    slot_text = " ".join(p for p in (date_iso, time_val) if p).strip() or "Today"
    ok = False
    if settings.wa_table_assigned_template:
        ok = await _send_template(pnid, to, settings.wa_table_assigned_template, [
            guest_name or "Guest",
            cafe_name,
            table_label,
            slot_text,
        ])
    if not ok:
        details = []
        if date_iso:
            details.append(f"• Date: *{date_iso}*")
        if time_val:
            details.append(f"• Time: *{time_val}*")
        if party_size:
            details.append(f"• Guests: *{party_size}*")
        details.append(f"• Assigned Table: *{table_label}*")
        details_block = "\n".join(details)
        body = (
            f"🪑 *Table Assigned at {cafe_name}!*\n\n"
            f"Hi {guest_name or 'there'}, your table is ready for your reservation:\n"
            f"{details_block}\n\n"
            "We look forward to hosting you!"
        )
        ok = await send_text(pnid, to, body)
    if not ok:
        _dedupe_release(dedupe_key)
    return ok
