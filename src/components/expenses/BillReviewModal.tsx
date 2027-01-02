import { useState } from 'react';
import { api } from '../../lib/backend';
import {
  ALL_EXPENSE_CATEGORIES,
  BillLineItemRecord,
  BillPaymentMode,
  BillRecord,
  CostType,
  MasterItemRecord,
} from './types';
import { AlertTriangle, Archive, CheckCircle2, Plus, RotateCcw, Trash2, X, ZoomIn, ZoomOut } from 'lucide-react';

interface Props {
  bill: BillRecord;
  masterItems: MasterItemRecord[];
  canManageArchive?: boolean;
  onMasterItemCreated: (item: MasterItemRecord) => void;
  onArchive?: (bill: BillRecord) => void;
  onRestore?: (bill: BillRecord) => void;
  onDelete?: (bill: BillRecord) => void;
  onClose: () => void;
  onConfirmed: (approved: BillRecord) => void;
  onShowToast: (msg: string, type?: 'success' | 'warning' | 'error' | 'info') => void;
}

export function BillReviewModal({
  bill,
  masterItems,
  canManageArchive = false,
  onMasterItemCreated,
  onArchive,
  onRestore,
  onDelete,
  onClose,
  onConfirmed,
  onShowToast,
}: Props) {
  const [zoom, setZoom] = useState(1);
  const [vendorName, setVendorName] = useState(bill.vendor_name_raw);
  const [billDate, setBillDate] = useState(bill.bill_date);
  const [invoiceNo, setInvoiceNo] = useState(bill.invoice_number);
  const [costType, setCostType] = useState<CostType>(bill.cost_type);
  const [category, setCategory] = useState(bill.category || 'Other');
  const [paymentMode, setPaymentMode] = useState<BillPaymentMode>(bill.payment_mode || 'CASH');
  const [taxAmount, setTaxAmount] = useState(String(bill.tax_amount));
  const [totalAmount, setTotalAmount] = useState(String(bill.total_amount));
  const [notes, setNotes] = useState(bill.notes || '');
  const [lines, setLines] = useState<BillLineItemRecord[]>(bill.line_items || []);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState('');

  const linesSum = lines.reduce((s, l) => s + Number(l.line_total || 0), 0);
  const computedTotal = Number((linesSum + Number(taxAmount || 0)).toFixed(2));
  const mathMismatch = lines.length > 0 && Math.abs(computedTotal - Number(totalAmount || 0)) > 1.0;

  const syncTotalFromLines = (nextLines: BillLineItemRecord[], nextTax = taxAmount) => {
    const sum = nextLines.reduce((s, l) => s + Number(l.line_total || 0), 0);
    setTotalAmount(String(Number((sum + Number(nextTax || 0)).toFixed(2))));
  };

  const updateLine = (idx: number, patch: Partial<BillLineItemRecord>) => {
    setLines((prev) => {
      const next = prev.map((l, i) => (i === idx ? { ...l, ...patch } : l));
      if ('line_total' in patch || 'quantity' in patch || 'unit_price' in patch) {
        syncTotalFromLines(next);
      }
      return next;
    });
  };

  const removeLine = (idx: number) => {
    setLines((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      if (next.length > 0) syncTotalFromLines(next);
      return next;
    });
  };

  const addBlankLine = () => {
    setLines((prev) => [
      ...prev,
      { raw_text: '', master_item_id: null, quantity: 1, unit: 'pcs', unit_price: 0, line_total: 0, unit_multiplier: 1, confidence_score: 1 },
    ]);
  };

  const createQuickMasterItem = async (idx: number, defaultName: string) => {
    const name = prompt('New Master Inventory Item name:', defaultName)?.trim();
    if (!name) return;
    const unitInput = (prompt('Base unit (g, ml, or pcs):', 'g') || 'g').trim().toLowerCase();
    const base_unit = unitInput === 'ml' || unitInput === 'pcs' ? unitInput : 'g';
    try {
      const created = await api<MasterItemRecord>('/expenses/master-items', {
        method: 'POST',
        json: { name, base_unit },
      });
      onMasterItemCreated(created);
      updateLine(idx, { master_item_id: created.id, remember_alias: true });
      onShowToast(`Added "${created.name}" (${created.base_unit})`, 'success');
    } catch (e) {
      onShowToast((e as Error).message, 'error');
    }
  };

  const confirm = async () => {
    setSaveError('');
    const cleanTotal = Math.max(0, Number(totalAmount) || 0);
    const cleanTax = Math.max(0, Number(taxAmount) || 0);
    const cleanDate = billDate || new Date().toISOString().slice(0, 10);
    const cleanLines = lines
      .filter((l) => l.raw_text.trim())
      .map((l) => {
        const qty = Number(l.quantity);
        const mult = Number(l.unit_multiplier);
        const up = Number(l.unit_price);
        const lt = Number(l.line_total);
        const conf = Number(l.confidence_score);
        return {
          raw_text: l.raw_text.trim().slice(0, 240),
          master_item_id: l.master_item_id || null,
          quantity: Number.isFinite(qty) && qty > 0 ? qty : 1,
          unit: (l.unit || 'pcs').trim().slice(0, 30) || 'pcs',
          unit_price: Number.isFinite(up) && up >= 0 ? up : 0,
          line_total: Number.isFinite(lt) && lt >= 0 ? lt : 0,
          unit_multiplier: Number.isFinite(mult) && mult > 0 ? mult : 1,
          confidence_score: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf > 1 && conf <= 100 ? conf / 100 : conf)) : 1,
          remember_alias: Boolean(l.remember_alias),
        };
      });

    setBusy(true);
    try {
      const subtotal = Math.max(0, Number((cleanTotal - cleanTax).toFixed(2)));
      const approved = await api<BillRecord>(`/expenses/${bill.id}/confirm`, {
        method: 'POST',
        json: {
          vendor_name: vendorName.trim(),
          bill_date: cleanDate,
          invoice_number: invoiceNo.trim(),
          cost_type: costType,
          category: category || 'Other',
          subtotal,
          tax_amount: cleanTax,
          total_amount: cleanTotal,
          payment_mode: paymentMode,
          notes: notes.trim(),
          line_items: cleanLines,
        },
      });
      onShowToast('Bill approved & inventory updated', 'success');
      onConfirmed(approved);
    } catch (e) {
      const msg = (e as Error).message || 'Could not save bill';
      setSaveError(msg);
      onShowToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const isPdf = bill.image_url.toLowerCase().endsWith('.pdf');

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-3">
      <div className="bg-white rounded-xl border border-[#DEDFD8] w-full max-w-6xl h-[90vh] flex flex-col overflow-hidden shadow-2xl">
        <div className="px-5 py-3 border-b border-[#DEDFD8] bg-[#F7F6F3] flex items-center justify-between">
          <div>
            <h2 className="text-[16px] font-bold text-[#282824]">5-Second Bill Review &amp; Approval</h2>
            <p className="text-[12px] text-[#63635D]">Verify extracted values, map COGS items to stock, and approve.</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded hover:bg-[#DEDFD8]/60 text-[#63635D]">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 grid grid-cols-1 lg:grid-cols-2 overflow-hidden">
          {/* Left: Zoomable Bill Image / PDF */}
          <div className="bg-[#1F1F1D] flex flex-col overflow-hidden border-b lg:border-b-0 lg:border-r border-[#DEDFD8] min-h-[240px]">
            <div className="px-3 py-2 bg-[#282824] text-white flex items-center justify-between text-[12px]">
              <span>Uploaded Bill Preview</span>
              {!isPdf && bill.image_url && (
                <div className="flex items-center gap-1">
                  <button onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))} className="p-1 rounded hover:bg-white/10"><ZoomOut className="w-4 h-4" /></button>
                  <span className="w-12 text-center">{Math.round(zoom * 100)}%</span>
                  <button onClick={() => setZoom((z) => Math.min(3, z + 0.25))} className="p-1 rounded hover:bg-white/10"><ZoomIn className="w-4 h-4" /></button>
                </div>
              )}
            </div>
            <div className="flex-1 overflow-auto flex items-center justify-center p-4">
              {!bill.image_url ? (
                <p className="text-[#A8A8A0] text-[13px]">No file attached (Manual / Recurring bill)</p>
              ) : isPdf ? (
                <iframe src={bill.image_url} title="Bill PDF" className="w-full h-full min-h-[360px] bg-white rounded" />
              ) : (
                <img
                  src={bill.image_url}
                  alt="Vendor bill"
                  style={{ transform: `scale(${zoom})`, transformOrigin: 'center center' }}
                  className="max-w-full max-h-full object-contain transition-transform"
                />
              )}
            </div>
          </div>

          {/* Right: Editable Review Form */}
          <div className="p-5 overflow-y-auto space-y-4">
            {(bill.ocr_error || mathMismatch || bill.is_duplicate) && (
              <div className="space-y-2">
                {bill.ocr_error && (
                  <div className="p-3 rounded-lg bg-[#FFF2D1] border border-[#825400]/30 text-[#825400] text-[12px] flex gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{bill.ocr_error}</span>
                  </div>
                )}
                {mathMismatch && (
                  <div className="p-3 rounded-lg bg-[#FDECEC] border border-[#AD3030]/30 text-[#AD3030] text-[12px] flex items-center justify-between gap-2">
                    <div className="flex gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>Math mismatch: Products (₹{linesSum.toFixed(2)}) + Tax (₹{Number(taxAmount || 0).toFixed(2)}) = ₹{computedTotal.toFixed(2)} ≠ Total (₹{Number(totalAmount || 0).toFixed(2)}).</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTotalAmount(String(computedTotal))}
                      className="px-2.5 py-1 rounded bg-[#AD3030] text-white text-[11px] font-bold shrink-0 cursor-pointer"
                    >
                      Use ₹{computedTotal.toFixed(2)}
                    </button>
                  </div>
                )}
                {bill.is_duplicate && (
                  <div className="p-3 rounded-lg bg-[#FDECEC] border border-[#AD3030]/30 text-[#AD3030] text-[12px] flex gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>Possible duplicate: A bill with the same vendor, date, and total already exists.</span>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 text-[13px]">
              <div className="col-span-2 sm:col-span-1">
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Vendor Name</label>
                <input value={vendorName} onChange={(e) => setVendorName(e.target.value)} className="w-full h-9 px-2.5 border border-[#DEDFD8] rounded" />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Bill Date</label>
                <input type="date" value={billDate} onChange={(e) => setBillDate(e.target.value)} className="w-full h-9 px-2.5 border border-[#DEDFD8] rounded" />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Invoice #</label>
                <input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} className="w-full h-9 px-2.5 border border-[#DEDFD8] rounded" />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Cost Type</label>
                <select value={costType} onChange={(e) => setCostType(e.target.value as CostType)} className="w-full h-9 px-2 border border-[#DEDFD8] rounded bg-white">
                  <option value="COGS">COGS (Direct Food/Pkg)</option>
                  <option value="OPEX">OpEx (Operating Expense)</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Category</label>
                <select value={category} onChange={(e) => setCategory(e.target.value)} className="w-full h-9 px-2 border border-[#DEDFD8] rounded bg-white">
                  {ALL_EXPENSE_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Payment Mode</label>
                <select value={paymentMode} onChange={(e) => setPaymentMode(e.target.value as BillPaymentMode)} className="w-full h-9 px-2 border border-[#DEDFD8] rounded bg-white">
                  {(['CASH', 'UPI', 'BANK', 'CREDIT'] as BillPaymentMode[]).map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Tax (₹)</label>
                <input
                  type="number"
                  step="0.01"
                  value={taxAmount}
                  onChange={(e) => {
                    const nextTax = e.target.value;
                    setTaxAmount(nextTax);
                    if (lines.length > 0) syncTotalFromLines(lines, nextTax);
                  }}
                  className="w-full h-9 px-2.5 border border-[#DEDFD8] rounded tabular-nums"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Total Amount (₹)</label>
                <input
                  type="number"
                  step="0.01"
                  value={totalAmount}
                  onChange={(e) => setTotalAmount(e.target.value)}
                  className={`w-full h-9 px-2.5 border rounded font-bold tabular-nums ${mathMismatch ? 'border-[#AD3030] bg-[#FDECEC]' : 'border-[#DEDFD8]'}`}
                />
              </div>
            </div>

            {/* Line items + COGS Master Item Mapping */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-[13px] font-bold text-[#282824]">Line Items ({lines.length})</h3>
                <button type="button" onClick={addBlankLine} className="text-[12px] font-semibold text-[#3D580B] flex items-center gap-1">
                  <Plus className="w-3.5 h-3.5" /> Add row
                </button>
              </div>

              {lines.map((li, idx) => {
                const lowConf = li.confidence_score < 0.8;
                return (
                  <div
                    key={idx}
                    className={`p-3 rounded-lg border space-y-2 text-[12px] ${lowConf ? 'bg-[#FFF9E6] border-[#D99B00]' : 'bg-[#F7F6F3] border-[#DEDFD8]'}`}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        placeholder="Bill item description"
                        value={li.raw_text}
                        onChange={(e) => updateLine(idx, { raw_text: e.target.value })}
                        className="flex-1 h-8 px-2 bg-white border border-[#DEDFD8] rounded"
                      />
                      <input
                        type="number"
                        step="0.01"
                        title="Qty"
                        value={li.quantity}
                        onChange={(e) => {
                          const qty = Number(e.target.value);
                          const nextPatch: Partial<BillLineItemRecord> = { quantity: qty };
                          if (li.unit_price > 0) {
                            nextPatch.line_total = Number((qty * li.unit_price).toFixed(2));
                          }
                          updateLine(idx, nextPatch);
                        }}
                        className="w-16 h-8 px-2 bg-white border border-[#DEDFD8] rounded tabular-nums"
                      />
                      <input
                        placeholder="unit"
                        value={li.unit}
                        onChange={(e) => updateLine(idx, { unit: e.target.value })}
                        className="w-14 h-8 px-1.5 bg-white border border-[#DEDFD8] rounded"
                      />
                      <input
                        type="number"
                        step="0.01"
                        title="Line Total ₹"
                        value={li.line_total}
                        onChange={(e) => {
                          const total = Number(e.target.value);
                          const unitPrice = li.quantity > 0 ? Number((total / li.quantity).toFixed(2)) : 0;
                          updateLine(idx, { line_total: total, unit_price: unitPrice });
                        }}
                        className="w-20 h-8 px-2 bg-white border border-[#DEDFD8] rounded font-semibold tabular-nums"
                      />
                      <button type="button" onClick={() => removeLine(idx)} className="text-[#AD3030] p-1 cursor-pointer">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>

                    {costType === 'COGS' && (
                      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-[#DEDFD8]/70">
                        <select
                          value={li.master_item_id || ''}
                          onChange={(e) => updateLine(idx, { master_item_id: e.target.value || null })}
                          className="flex-1 min-w-[160px] h-8 px-2 bg-white border border-[#DEDFD8] rounded"
                        >
                          <option value="">— Map to Inventory Item —</option>
                          {masterItems.map((m) => (
                            <option key={m.id} value={m.id}>{m.name} ({m.base_unit})</option>
                          ))}
                        </select>
                        <button type="button" onClick={() => createQuickMasterItem(idx, li.raw_text)} className="px-2 h-8 rounded border border-[#DEDFD8] bg-white font-medium">
                          + New
                        </button>
                        <label className="flex items-center gap-1" title="Multiplier to base unit (e.g. 1 Tin = 15000 ml)">
                          <span>×</span>
                          <input
                            type="number"
                            step="0.01"
                            value={li.unit_multiplier}
                            onChange={(e) => updateLine(idx, { unit_multiplier: Number(e.target.value) || 1 })}
                            className="w-16 h-8 px-1.5 bg-white border border-[#DEDFD8] rounded tabular-nums"
                          />
                        </label>
                        <label className="flex items-center gap-1 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(li.remember_alias)}
                            onChange={(e) => updateLine(idx, { remember_alias: e.target.checked })}
                          />
                          <span>Remember for vendor</span>
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Notes</label>
              <input value={notes} onChange={(e) => setNotes(e.target.value)} className="w-full h-9 px-2.5 border border-[#DEDFD8] rounded text-[13px]" />
            </div>
          </div>
        </div>

        {saveError && (
          <div className="px-5 py-2 bg-[#FDECEC] border-t border-[#AD3030]/30 text-[#AD3030] text-[12px] font-medium flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{saveError}</span>
          </div>
        )}

        <div className="px-5 py-3 border-t border-[#DEDFD8] bg-[#F7F6F3] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {bill.status === 'APPROVED' && canManageArchive && onArchive && (
              <button
                type="button"
                onClick={() => onArchive(bill)}
                className="h-10 px-3.5 rounded-md border border-[#825400]/30 bg-[#FFF2D1] text-[#825400] text-[13px] font-semibold inline-flex items-center gap-1.5 hover:bg-[#fae7b6] cursor-pointer"
              >
                <Archive className="w-4 h-4" /> Archive
              </button>
            )}
            {bill.status === 'ARCHIVED' && canManageArchive && onRestore && (
              <button
                type="button"
                onClick={() => onRestore(bill)}
                className="h-10 px-3.5 rounded-md border border-[#256044]/30 bg-[#EAF5EE] text-[#256044] text-[13px] font-semibold inline-flex items-center gap-1.5 hover:bg-[#d8ecdf] cursor-pointer"
              >
                <RotateCcw className="w-4 h-4" /> Restore
              </button>
            )}
            {(bill.status === 'DRAFT' || canManageArchive) && onDelete && (
              <button
                type="button"
                onClick={() => onDelete(bill)}
                className="h-10 px-3.5 rounded-md border border-[#AD3030]/30 bg-[#FDECEC] text-[#AD3030] text-[13px] font-semibold inline-flex items-center gap-1.5 hover:bg-[#fad7d7] cursor-pointer"
              >
                <Trash2 className="w-4 h-4" /> Delete
              </button>
            )}
          </div>
          <div className="flex items-center gap-3 ml-auto">
            <button onClick={onClose} className="h-10 px-4 rounded-md border border-[#DEDFD8] bg-white text-[13px] font-medium cursor-pointer">Cancel</button>
            <button
              disabled={busy || bill.status === 'APPROVED' || bill.status === 'ARCHIVED'}
              onClick={confirm}
              className="h-10 px-5 rounded-md bg-[#3D580B] text-white text-[13px] font-semibold flex items-center gap-2 disabled:opacity-40 cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4" />
              {busy
                ? 'Saving…'
                : bill.status === 'APPROVED'
                ? 'Already Saved'
                : bill.status === 'ARCHIVED'
                ? 'Archived'
                : `Save Bill · ₹${Number(totalAmount || 0).toFixed(2)}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
