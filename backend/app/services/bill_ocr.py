"""Vision LLM bill extraction service (Gemini 2.5 Flash / OpenAI Vision) with graceful fallback."""
import base64
import json
import logging
from datetime import date

import httpx

from ..config import settings

log = logging.getLogger("bill_ocr")

SYSTEM_PROMPT = """You are a precise Indian restaurant accounting & invoice OCR assistant.
Extract structured data from the uploaded vendor bill, receipt, or invoice (image or PDF).
Return ONLY valid JSON with no markdown fences and no extra commentary matching this exact schema:
{
  "vendor_name": "string",
  "bill_date": "YYYY-MM-DD",
  "invoice_number": "string",
  "subtotal": 0.0,
  "tax_amount": 0.0,
  "total_amount": 0.0,
  "predicted_cost_type": "COGS" | "OPEX",
  "predicted_category": "Meat" | "Dairy" | "Vegetables" | "Groceries" | "Beverages" | "Packaging" | "LPG Gas" | "Rent" | "Utilities" | "Salaries" | "Maintenance" | "Other",
  "line_items": [
    {
      "raw_text": "exact item description from bill",
      "quantity": 1.0,
      "unit": "kg|g|l|ml|pcs|tin|box|pack",
      "unit_price": 0.0,
      "line_total": 0.0,
      "confidence": 0.95
    }
  ]
}
Rules:
- Extract EVERY product / item row from the bill (both printed and handwritten Indian kirana/wholesale/supermarket receipts).
- For every line item: if line_total is missing, compute quantity * unit_price; if unit_price is missing, compute line_total / quantity.
- If grand total_amount is missing or cut off, compute sum(line_total) + tax_amount.
- COGS = raw ingredients, food, beverages, dairy, meat, vegetables, packaging.
- OPEX = LPG gas, rent, electricity/utilities, salaries, repairs, cleaning, internet.
- Set confidence between 0.0 and 1.0 per line item; use < 0.75 when blurry or handwritten.
- If a field is unreadable, use 0.0 for numbers, "" for strings, and today's date for bill_date."""


def _empty_payload(error: str = "") -> dict:
    return {
        "vendor_name": "",
        "bill_date": date.today().isoformat(),
        "invoice_number": "",
        "subtotal": 0.0,
        "tax_amount": 0.0,
        "total_amount": 0.0,
        "predicted_cost_type": "COGS",
        "predicted_category": "Other",
        "line_items": [],
        "ocr_error": error,
    }


def _strip_fences(raw: str) -> str:
    txt = raw.strip()
    if txt.startswith("```"):
        lines = txt.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        txt = "\n".join(lines)
    return txt.strip()


async def extract_bill_with_vision(content: bytes, mime_type: str) -> dict:
    b64 = base64.b64encode(content).decode("ascii")

    if settings.gemini_api_key:
        api_key = settings.gemini_api_key.strip()
        body = {
            "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
            "contents": [{
                "parts": [
                    {"text": "Extract vendor, date, tax, grand total, and EVERY single product line item from this bill."},
                    {"inlineData": {"mimeType": mime_type, "data": b64}},
                ]
            }],
            "generationConfig": {
                "responseMimeType": "application/json",
                "temperature": 0.1,
                "thinkingConfig": {"thinkingBudget": 0},
            },
        }
        errors: list[str] = []
        for model in ("gemini-2.5-flash", "gemini-2.5-flash-lite"):
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
            try:
                async with httpx.AsyncClient(timeout=45) as c:
                    r = await c.post(url, headers={"x-goog-api-key": api_key}, json=body)
                    if r.status_code >= 400:
                        detail = ""
                        try:
                            detail = r.json().get("error", {}).get("message", "")
                        except Exception:
                            detail = r.text[:160]
                        raise RuntimeError(f"{model} HTTP {r.status_code}: {detail or r.reason_phrase}")
                    text = r.json()["candidates"][0]["content"]["parts"][0]["text"]
                    parsed = json.loads(_strip_fences(text))
                    print(f"[OCR] {model} ok vendor={parsed.get('vendor_name')!r} items={len(parsed.get('line_items') or [])} total={parsed.get('total_amount')}", flush=True)
                    return parsed | {"ocr_error": ""}
            except Exception as exc:
                err_msg = str(exc)
                errors.append(err_msg)
                print(f"[OCR] {model} failed: {err_msg}", flush=True)
                log.warning("Gemini OCR (%s) failed: %s", model, err_msg)
        summary = errors[0] if errors else "Unknown OCR error"
        return _empty_payload(f"Could not auto-read bill ({summary[:160]}). Please enter details manually.")

    if settings.openai_api_key and mime_type.startswith("image/"):
        body = {
            "model": "gpt-4o-mini",
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": [
                    {"type": "text", "text": "Extract all fields and line items from this vendor bill."},
                    {"type": "image_url", "image_url": {"url": f"data:{mime_type};base64,{b64}"}},
                ]},
            ],
            "temperature": 0.1,
        }
        try:
            async with httpx.AsyncClient(timeout=45) as c:
                r = await c.post(
                    "https://api.openai.com/v1/chat/completions",
                    headers={"Authorization": f"Bearer {settings.openai_api_key}"},
                    json=body,
                )
                r.raise_for_status()
                text = r.json()["choices"][0]["message"]["content"]
                return json.loads(_strip_fences(text)) | {"ocr_error": ""}
        except Exception as exc:
            log.warning("OpenAI OCR failed: %s", exc)
            return _empty_payload("Could not auto-read bill (blurry or API error). Please enter details manually.")

    return _empty_payload("No Vision AI key configured (GEMINI_API_KEY / OPENAI_API_KEY). Saved as draft for manual review.")
