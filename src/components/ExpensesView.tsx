import { useEffect, useRef, useState } from 'react';
import { api, API_BASE, ApiError, enqueueMutation, ensureFreshToken, getSession } from '../lib/backend';
import { BillReviewModal } from './expenses/BillReviewModal';
import {
  ALL_EXPENSE_CATEGORIES,
  BillPaymentMode,
  BillRecord,
  BillStatus,
  COGS_CATEGORIES,
  CostType,
  ExpenseSummary,
  MasterItemRecord,
  OPEX_CATEGORIES,
  QUICK_PRESETS,
  RecurringExpenseRecord,
} from './expenses/types';
import { Archive, Camera, FileText, Plus, RefreshCw, RotateCcw, Sparkles, Trash2, Upload, X } from 'lucide-react';
import { ThinkingOrb } from './ThinkingOrb';

type Tab = 'ledger' | 'upload' | 'manual';

export function ExpensesView({
  onShowToast,
}: {
  onShowToast: (msg: string, type?: 'success' | 'warning' | 'error' | 'info') => void;
}) {
  const session = getSession();
  const [tab, setTab] = useState<Tab>('ledger');
  const [summary, setSummary] = useState<ExpenseSummary | null>(null);
  const [bills, setBills] = useState<BillRecord[]>([]);
  const [masterItems, setMasterItems] = useState<MasterItemRecord[]>([]);
  const [recurring, setRecurring] = useState<RecurringExpenseRecord[]>([]);
  const [reviewBill, setReviewBill] = useState<BillRecord | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const isOwnerOrAdmin = session?.role === 'OWNER' || session?.role === 'CAFE_ADMIN' || session?.role === 'SUPER_ADMIN';

  // Live Camera Modal state (works on Mobile Web, Desktop, and Android APK WebView)
  const [cameraOpen, setCameraOpen] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fallbackCameraInputRef = useRef<HTMLInputElement | null>(null);

  const stopCamera = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCameraOpen(false);
  };

  const handleOpenCamera = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      fallbackCameraInputRef.current?.click();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1600 }, height: { ideal: 1200 } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraOpen(true);
      window.setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => undefined);
        }
      }, 50);
    } catch {
      // Fallback to native file/camera picker if browser/device denies WebRTC camera
      fallbackCameraInputRef.current?.click();
    }
  };

  const handleCaptureCameraFrame = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    stopCamera();
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const file = new File([blob], `bill-camera-${Date.now()}.jpg`, { type: 'image/jpeg' });
        handleUploadExtract(file);
      },
      'image/jpeg',
      0.88
    );
  };

  useEffect(() => {
    return () => {
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // Ledger filters
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + '01';
  const [startDate, setStartDate] = useState(monthStart);
  const [endDate, setEndDate] = useState(today);
  const [filterCost, setFilterCost] = useState<'' | CostType>('');
  const [filterCategory, setFilterCategory] = useState('');
  const [filterStatus, setFilterStatus] = useState<'' | BillStatus>('');

  // Manual entry state
  const [mVendor, setMVendor] = useState('');
  const [mAmount, setMAmount] = useState('');
  const [mCostType, setMCostType] = useState<CostType>('COGS');
  const [mCategory, setMCategory] = useState('Vegetables');
  const [mPayment, setMPayment] = useState<BillPaymentMode>('CASH');
  const [mDate, setMDate] = useState(today);
  const [mNotes, setMNotes] = useState('');
  const [mBusy, setMBusy] = useState(false);

  // Recurring form
  const [rTitle, setRTitle] = useState('');
  const [rAmount, setRAmount] = useState('');
  const [rCategory, setRCategory] = useState('Rent');
  const [rDay, setRDay] = useState('1');

  const loadAll = () => {
    if (!session?.outlet) return;
    const qs = new URLSearchParams();
    if (startDate) qs.set('start_date', startDate);
    if (endDate) qs.set('end_date', endDate);
    if (filterCost) qs.set('cost_type', filterCost);
    if (filterCategory) qs.set('category', filterCategory);
    if (filterStatus) qs.set('status', filterStatus);

    api<ExpenseSummary>(`/expenses/summary?start_date=${startDate}&end_date=${endDate}`).then(setSummary).catch(() => undefined);
    api<BillRecord[]>(`/expenses/bills?${qs}`).then(setBills).catch(() => undefined);
    api<MasterItemRecord[]>('/expenses/master-items').then(setMasterItems).catch(() => undefined);
    api<RecurringExpenseRecord[]>('/expenses/recurring').then(setRecurring).catch(() => undefined);
  };

  useEffect(() => {
    loadAll();
  }, [session?.outlet?.id, startDate, endDate, filterCost, filterCategory, filterStatus]);

  if (!session?.outlet) {
    return (
      <div className="p-8 max-w-xl mx-auto text-center text-[#63635D]">
        Sign in via <b>Cloud Login</b> in the top bar to capture vendor bills with AI OCR, track COGS vs. OpEx, and compute Food Cost %.
      </div>
    );
  }

  const prepareBillFile = async (file: File): Promise<File> => {
    if (!file.type.startsWith('image/')) return file;
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onerror = () => resolve(file);
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => resolve(file);
        img.onload = () => {
          const maxDim = 1600;
          const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) return resolve(file);
          ctx.drawImage(img, 0, 0, w, h);
          canvas.toBlob(
            (blob) => {
              if (!blob) return resolve(file);
              const safeName = (file.name || 'bill-photo').replace(/\.[^.]+$/, '') + '.jpg';
              resolve(new File([blob], safeName, { type: 'image/jpeg' }));
            },
            'image/jpeg',
            0.85
          );
        };
        img.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    });
  };

  const handleUploadExtract = async (file: File) => {
    setExtracting(true);
    try {
      const prepared = await prepareBillFile(file);
      const form = new FormData();
      form.set('file', prepared);
      const freshToken = (await ensureFreshToken()) || getSession()?.token || session.token;
      const r = await fetch(`${API_BASE}/expenses/extract`, {
        method: 'POST',
        body: form,
        headers: { Authorization: `Bearer ${freshToken}` },
      });
      if (!r.ok) {
        const e = await r.json().catch(() => ({}));
        throw new Error(typeof e.detail === 'string' ? e.detail : 'Bill upload failed');
      }
      const draft: BillRecord = await r.json();
      setReviewBill(draft);
      if (draft.ocr_error) {
        onShowToast(draft.ocr_error, 'warning');
      } else {
        onShowToast('Bill details extracted! Review & approve below.', 'success');
      }
      loadAll();
    } catch (e) {
      onShowToast((e as Error).message, 'error');
    } finally {
      setExtracting(false);
    }
  };

  const handleManualSave = async () => {
    setMBusy(true);
    const payload = {
      vendor_name: mVendor,
      bill_date: mDate,
      cost_type: mCostType,
      category: mCategory,
      amount: Number(mAmount),
      payment_mode: mPayment,
      notes: mNotes,
    };
    try {
      if (!navigator.onLine) {
        enqueueMutation({ path: '/expenses/manual', method: 'POST', json: payload });
        setMVendor('');
        setMAmount('');
        setMNotes('');
        onShowToast('Saved offline — will sync automatically when Wi-Fi returns', 'info');
        setTab('ledger');
        return;
      }
      await api('/expenses/manual', { method: 'POST', json: payload });
      setMVendor('');
      setMAmount('');
      setMNotes('');
      onShowToast('Expense saved & approved', 'success');
      loadAll();
      setTab('ledger');
    } catch (e) {
      const st = e instanceof ApiError ? e.status : 0;
      if (st === 0 || st >= 500) {
        enqueueMutation({ path: '/expenses/manual', method: 'POST', json: payload });
        setMVendor('');
        setMAmount('');
        setMNotes('');
        onShowToast('Offline — expense queued and will sync automatically', 'info');
        setTab('ledger');
      } else {
        onShowToast((e as Error).message, 'error');
      }
    } finally {
      setMBusy(false);
    }
  };

  const applyPreset = (p: (typeof QUICK_PRESETS)[number]) => {
    setMCostType(p.cost_type);
    setMCategory(p.category);
    setMAmount(String(p.amount));
    setMPayment(p.payment_mode);
    setMVendor(p.vendor_name);
  };

  const handleAddRecurring = async () => {
    try {
      await api('/expenses/recurring', {
        method: 'POST',
        json: { title: rTitle, cost_type: 'OPEX', category: rCategory, amount: Number(rAmount), day_of_month: Number(rDay) || 1 },
      });
      setRTitle('');
      setRAmount('');
      onShowToast('Recurring expense added', 'success');
      loadAll();
    } catch (e) {
      onShowToast((e as Error).message, 'error');
    }
  };

  const handleArchiveBill = async (b: BillRecord) => {
    if (!window.confirm(`Archive "${b.vendor_name_raw || 'Manual Entry'}" (₹${b.total_amount.toLocaleString('en-IN')})? It will be removed from active totals and can be restored anytime from Archived.`)) {
      return;
    }
    setActionBusyId(b.id);
    try {
      await api(`/expenses/${b.id}/archive`, { method: 'POST' });
      onShowToast('Expense archived & totals updated', 'info');
      if (reviewBill?.id === b.id) setReviewBill(null);
      loadAll();
    } catch (e) {
      onShowToast((e as Error).message, 'error');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleRestoreBill = async (b: BillRecord) => {
    setActionBusyId(b.id);
    try {
      await api(`/expenses/${b.id}/restore`, { method: 'POST' });
      onShowToast('Expense restored to active ledger', 'success');
      if (reviewBill?.id === b.id) setReviewBill(null);
      loadAll();
    } catch (e) {
      onShowToast((e as Error).message, 'error');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleDeleteBill = async (b: BillRecord) => {
    if (!window.confirm(`Permanently delete "${b.vendor_name_raw || 'Manual Entry'}" (₹${b.total_amount.toLocaleString('en-IN')})? This cannot be undone.`)) {
      return;
    }
    setActionBusyId(b.id);
    try {
      await api(`/expenses/${b.id}`, { method: 'DELETE' });
      onShowToast('Expense permanently deleted', 'info');
      if (reviewBill?.id === b.id) setReviewBill(null);
      loadAll();
    } catch (e) {
      onShowToast((e as Error).message, 'error');
    } finally {
      setActionBusyId(null);
    }
  };

  const generateRecurring = async () => {
    const res = await api<{ generated: number }>('/expenses/recurring/generate', { method: 'POST' });
    onShowToast(`Generated ${res.generated} due draft bill(s)`, 'info');
    loadAll();
  };

  const catsForManual = mCostType === 'COGS' ? COGS_CATEGORIES : OPEX_CATEGORIES;

  return (
    <div className="flex-1 min-h-0 w-full overflow-y-auto">
    <div className="p-4 sm:p-6 pb-24 md:pb-8 max-w-6xl mx-auto space-y-5">
      {/* Header + Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-bold text-[#282824]">Expenses &amp; AI Bill Capture</h1>
          <p className="text-[13px] text-[#63635D]">Separate Direct Food/Pkg Costs (COGS) from Operating Expenses (OpEx).</p>
        </div>
        <div className="flex bg-white rounded-lg border border-[#DEDFD8] p-1 gap-1 w-full sm:w-auto overflow-x-auto no-scrollbar">
          {([
            ['ledger', 'Expenses Ledger'],
            ['upload', 'AI Bill Capture'],
            ['manual', 'Fast Manual & Recurring'],
          ] as [Tab, string][]).map(([id, label]) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`px-3.5 py-2 rounded-md text-[13px] font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                tab === id ? 'bg-[#3D580B] text-white' : 'text-[#282824] hover:bg-[#F7F6F3]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Summary KPI Header */}
      {summary && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Kpi title="Total COGS (Direct)" value={`₹${summary.total_cogs.toLocaleString('en-IN')}`} sub="Ingredients & packaging" />
          <Kpi title="Total OpEx (Operating)" value={`₹${summary.total_opex.toLocaleString('en-IN')}`} sub="Gas, rent, salaries, utils" />
          <Kpi
            title="Food Cost %"
            value={`${summary.food_cost_pct}%`}
            sub={`Sales: ₹${summary.total_sales.toLocaleString('en-IN')}`}
            accent={summary.food_cost_pct > 35 ? 'text-[#AD3030]' : 'text-[#256044]'}
          />
          <Kpi
            title="Net Profit"
            value={`₹${summary.net_profit.toLocaleString('en-IN')}`}
            sub={`Gross: ₹${summary.gross_profit.toLocaleString('en-IN')}`}
            accent={summary.net_profit >= 0 ? 'text-[#256044]' : 'text-[#AD3030]'}
          />
        </div>
      )}

      {/* TAB 1: Upload & Extract */}
      {tab === 'upload' && (
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const f = e.dataTransfer.files?.[0];
            if (f) handleUploadExtract(f);
          }}
          className="bg-white rounded-xl border-2 border-dashed border-[#DEDFD8] p-6 sm:p-10 text-center space-y-4"
        >
          <div className="w-16 h-16 mx-auto flex items-center justify-center">
            {extracting ? (
              <ThinkingOrb state="searching" size={64} />
            ) : (
              <div className="w-12 h-12 rounded-full bg-[#EDF3E4] text-[#3D580B] flex items-center justify-center">
                <Sparkles className="w-6 h-6" />
              </div>
            )}
          </div>
          <div>
            <h2 className="text-[17px] font-bold text-[#282824]">
              {extracting ? 'Reading bill with Vision AI…' : 'Scan or Upload Vendor Bill (Camera, Image, or PDF)'}
            </h2>
            <p className="text-[13px] text-[#63635D] mt-1">
              Auto-extracts vendor, date, GST, and line items, checks math &amp; duplicates, and maps to your stock.
            </p>
          </div>
          <div className="flex flex-col sm:flex-row justify-center gap-3">
            <button
              type="button"
              disabled={extracting}
              onClick={handleOpenCamera}
              className="h-11 px-5 rounded-lg bg-[#6E1414] hover:bg-[#550E0E] disabled:opacity-50 text-white text-[14px] font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
            >
              <Camera className="w-4 h-4" />
              <span>Open Camera &amp; Scan Bill</span>
            </button>
            <label className="h-11 px-5 rounded-lg bg-[#3D580B] hover:bg-[#314708] text-white text-[14px] font-semibold inline-flex items-center justify-center gap-2 cursor-pointer">
              <Upload className="w-4 h-4" />
              <span>Choose Image / PDF</span>
              <input
                type="file"
                accept="image/*,application/pdf"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) handleUploadExtract(f);
                }}
              />
            </label>
            <input
              ref={fallbackCameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) handleUploadExtract(f);
              }}
            />
          </div>
        </div>
      )}

      {/* TAB 2: Fast Manual Entry & Recurring */}
      {tab === 'manual' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div className="bg-white rounded-xl border border-[#DEDFD8] p-5 space-y-4">
            <h2 className="font-bold text-[16px] text-[#282824]">Fast Manual Entry</h2>
            <div className="flex flex-wrap gap-2">
              {QUICK_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => applyPreset(p)}
                  className="px-3 py-1.5 rounded-full bg-[#EDF3E4] text-[#3D580B] text-[12px] font-semibold hover:bg-[#dfeac9]"
                >
                  + {p.label} (₹{p.amount})
                </button>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-3 text-[13px]">
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Amount (₹)</label>
                <input type="number" step="0.01" value={mAmount} onChange={(e) => setMAmount(e.target.value)} className="w-full h-10 px-3 border border-[#DEDFD8] rounded font-bold text-[16px] tabular-nums" placeholder="0.00" />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Cost Type</label>
                <select value={mCostType} onChange={(e) => { const ct = e.target.value as CostType; setMCostType(ct); setMCategory(ct === 'COGS' ? 'Vegetables' : 'LPG Gas'); }} className="w-full h-10 px-2 border border-[#DEDFD8] rounded bg-white">
                  <option value="COGS">COGS (Direct Cost)</option>
                  <option value="OPEX">OpEx (Operating)</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Category</label>
                <select value={mCategory} onChange={(e) => setMCategory(e.target.value)} className="w-full h-10 px-2 border border-[#DEDFD8] rounded bg-white">
                  {catsForManual.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Payment Mode</label>
                <select value={mPayment} onChange={(e) => setMPayment(e.target.value as BillPaymentMode)} className="w-full h-10 px-2 border border-[#DEDFD8] rounded bg-white">
                  {(['CASH', 'UPI', 'BANK', 'CREDIT'] as BillPaymentMode[]).map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Date</label>
                <input type="date" value={mDate} onChange={(e) => setMDate(e.target.value)} className="w-full h-10 px-2.5 border border-[#DEDFD8] rounded" />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Vendor / Payee</label>
                <input value={mVendor} onChange={(e) => setMVendor(e.target.value)} placeholder="Optional" className="w-full h-10 px-2.5 border border-[#DEDFD8] rounded" />
              </div>
              <div className="col-span-2">
                <label className="block text-[11px] font-semibold text-[#63635D] mb-1">Notes</label>
                <input value={mNotes} onChange={(e) => setMNotes(e.target.value)} placeholder="Optional" className="w-full h-10 px-2.5 border border-[#DEDFD8] rounded" />
              </div>
            </div>

            <button
              disabled={mBusy || !Number(mAmount)}
              onClick={handleManualSave}
              className="w-full h-11 rounded-md bg-[#3D580B] text-white font-semibold flex items-center justify-center gap-2 disabled:opacity-40"
            >
              <Plus className="w-4 h-4" />
              {mBusy ? 'Saving…' : 'Save Expense'}
            </button>
          </div>

          <div className="bg-white rounded-xl border border-[#DEDFD8] p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-[16px] text-[#282824]">Monthly Recurring Bills</h2>
              <button onClick={generateRecurring} className="px-3 py-1.5 rounded border border-[#DEDFD8] bg-[#F7F6F3] text-[12px] font-semibold flex items-center gap-1.5">
                <RefreshCw className="w-3.5 h-3.5" /> Generate Due Drafts
              </button>
            </div>
            <div className="grid grid-cols-4 gap-2 text-[13px]">
              <input placeholder="Title (e.g. Shop Rent)" value={rTitle} onChange={(e) => setRTitle(e.target.value)} className="col-span-2 h-9 px-2.5 border border-[#DEDFD8] rounded" />
              <select value={rCategory} onChange={(e) => setRCategory(e.target.value)} className="h-9 px-2 border border-[#DEDFD8] rounded bg-white">
                {OPEX_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <input type="number" placeholder="₹ Amount" value={rAmount} onChange={(e) => setRAmount(e.target.value)} className="h-9 px-2 border border-[#DEDFD8] rounded" />
              <input type="number" min={1} max={28} placeholder="Day (1-28)" value={rDay} onChange={(e) => setRDay(e.target.value)} className="h-9 px-2 border border-[#DEDFD8] rounded" />
              <button disabled={!rTitle || !Number(rAmount)} onClick={handleAddRecurring} className="col-span-3 h-9 rounded bg-[#282824] text-white font-semibold disabled:opacity-40">
                Add Monthly Recurring Rule
              </button>
            </div>
            <div className="divide-y divide-[#DEDFD8] text-[13px]">
              {recurring.map((r) => (
                <div key={r.id} className="py-2 flex justify-between items-center">
                  <div><b>{r.title}</b> <span className="text-[#63635D]">· {r.category} · Day {r.day_of_month}</span></div>
                  <span className="font-bold tabular-nums">₹{r.amount.toLocaleString('en-IN')}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: Filterable Expenses Ledger */}
      {tab === 'ledger' && (
        <div className="bg-white rounded-xl border border-[#DEDFD8] overflow-hidden">
          <div className="p-3 border-b border-[#DEDFD8] bg-[#F7F6F3] flex flex-wrap gap-2 items-center text-[13px]">
            <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="h-9 px-2 border border-[#DEDFD8] rounded bg-white" />
            <span className="text-[#63635D]">to</span>
            <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="h-9 px-2 border border-[#DEDFD8] rounded bg-white" />
            <select value={filterCost} onChange={(e) => setFilterCost(e.target.value as '' | CostType)} className="h-9 px-2 border border-[#DEDFD8] rounded bg-white">
              <option value="">All Cost Types</option>
              <option value="COGS">COGS</option>
              <option value="OPEX">OpEx</option>
            </select>
            <select value={filterCategory} onChange={(e) => setFilterCategory(e.target.value)} className="h-9 px-2 border border-[#DEDFD8] rounded bg-white">
              <option value="">All Categories</option>
              {ALL_EXPENSE_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value as '' | BillStatus)} className="h-9 px-2 border border-[#DEDFD8] rounded bg-white">
              <option value="">All Active</option>
              <option value="DRAFT">Draft (Needs Review)</option>
              <option value="APPROVED">Approved</option>
              <option value="ARCHIVED">Archived</option>
            </select>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead className="bg-[#F7F6F3] border-b border-[#DEDFD8] text-[11px] uppercase text-[#63635D]">
                <tr>
                  <th className="p-3">Date</th>
                  <th className="p-3">Vendor / Title</th>
                  <th className="p-3">Type</th>
                  <th className="p-3">Category</th>
                  <th className="p-3">Payment</th>
                  <th className="p-3">Status</th>
                  <th className="p-3 text-right">Amount</th>
                  <th className="p-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DEDFD8]">
                {bills.length === 0 ? (
                  <tr><td colSpan={8} className="p-6 text-center text-[#63635D]">No bills match these filters. Upload a bill or use Fast Manual Entry.</td></tr>
                ) : (
                  bills.map((b) => (
                    <tr key={b.id} className="hover:bg-[#F7F6F3]/60">
                      <td className="p-3 tabular-nums">{b.bill_date}</td>
                      <td className="p-3 font-medium">
                        {b.vendor_name_raw || 'Manual Entry'}
                        {b.has_math_mismatch && <span className="ml-2 text-[11px] text-[#AD3030]">⚠ Math</span>}
                        {b.is_duplicate && <span className="ml-2 text-[11px] text-[#AD3030]">⚠ Dup</span>}
                      </td>
                      <td className="p-3">
                        <span className={`px-2 py-0.5 rounded text-[11px] font-semibold ${b.cost_type === 'COGS' ? 'bg-[#EDF3E4] text-[#3D580B]' : 'bg-[#EEF2FF] text-[#3730A3]'}`}>
                          {b.cost_type}
                        </span>
                      </td>
                      <td className="p-3">{b.category}</td>
                      <td className="p-3">{b.payment_mode}</td>
                      <td className="p-3">
                        <span
                          className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
                            b.status === 'APPROVED'
                              ? 'bg-[#EAF5EE] text-[#256044]'
                              : b.status === 'ARCHIVED'
                              ? 'bg-[#ECEBE6] text-[#63635D]'
                              : 'bg-[#FFF2D1] text-[#825400]'
                          }`}
                        >
                          {b.status}
                        </span>
                      </td>
                      <td className="p-3 text-right font-bold tabular-nums">₹{b.total_amount.toLocaleString('en-IN')}</td>
                      <td className="p-3 text-right">
                        <div className="inline-flex items-center justify-end gap-2">
                          <button onClick={() => setReviewBill(b)} className="text-[#3D580B] font-semibold inline-flex items-center gap-1 hover:underline cursor-pointer">
                            <FileText className="w-3.5 h-3.5" />
                            {b.status === 'DRAFT' ? 'Review' : 'View'}
                          </button>
                          {b.status === 'APPROVED' && isOwnerOrAdmin && (
                            <button
                              type="button"
                              disabled={actionBusyId === b.id}
                              onClick={() => handleArchiveBill(b)}
                              title="Archive expense"
                              className="p-1.5 rounded text-[#825400] hover:bg-[#FFF2D1] disabled:opacity-40 cursor-pointer"
                            >
                              <Archive className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {b.status === 'ARCHIVED' && isOwnerOrAdmin && (
                            <button
                              type="button"
                              disabled={actionBusyId === b.id}
                              onClick={() => handleRestoreBill(b)}
                              title="Restore expense"
                              className="p-1.5 rounded text-[#256044] hover:bg-[#EAF5EE] disabled:opacity-40 cursor-pointer"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {(b.status === 'DRAFT' || isOwnerOrAdmin) && (
                            <button
                              type="button"
                              disabled={actionBusyId === b.id}
                              onClick={() => handleDeleteBill(b)}
                              title={b.status === 'DRAFT' ? 'Delete draft' : 'Delete permanently'}
                              className="p-1.5 rounded text-[#AD3030] hover:bg-[#FDECEC] disabled:opacity-40 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {cameraOpen && (
        <div className="fixed inset-0 z-50 bg-black/85 flex flex-col items-center justify-center p-4">
          <div className="w-full max-w-md bg-[#1B1816] rounded-2xl overflow-hidden border border-white/15 shadow-2xl">
            <div className="px-4 py-3 flex items-center justify-between text-white border-b border-white/10">
              <span className="font-semibold text-[15px] flex items-center gap-2">
                <Camera className="w-4 h-4 text-[#D4AF63]" />
                Scan Vendor Bill
              </span>
              <button
                type="button"
                onClick={stopCamera}
                className="p-1.5 rounded-lg text-white/80 hover:bg-white/10 cursor-pointer"
                aria-label="Close camera"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="relative bg-black aspect-[3/4] max-h-[65dvh] w-full flex items-center justify-center overflow-hidden">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className="w-full h-full object-cover"
              />
            </div>
            <div className="p-4 flex items-center gap-3 bg-[#1B1816]">
              <button
                type="button"
                onClick={stopCamera}
                className="h-12 px-4 rounded-xl border border-white/20 text-white text-[14px] font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleCaptureCameraFrame}
                className="flex-1 h-12 rounded-xl bg-[#6E1414] hover:bg-[#550E0E] text-white text-[15px] font-bold flex items-center justify-center gap-2 cursor-pointer"
              >
                <Camera className="w-5 h-5" />
                Capture &amp; Extract Bill
              </button>
            </div>
          </div>
        </div>
      )}

      {reviewBill && (
        <BillReviewModal
          bill={reviewBill}
          masterItems={masterItems}
          canManageArchive={isOwnerOrAdmin}
          onMasterItemCreated={(m) => setMasterItems((prev) => [...prev, m])}
          onArchive={handleArchiveBill}
          onRestore={handleRestoreBill}
          onDelete={handleDeleteBill}
          onClose={() => setReviewBill(null)}
          onConfirmed={(approved) => {
            setReviewBill(null);
            setBills((prev) => [approved, ...prev.filter((b) => b.id !== approved.id)]);
            if (approved.bill_date && startDate && approved.bill_date < startDate) {
              setStartDate(approved.bill_date);
            }
            if (approved.bill_date && endDate && approved.bill_date > endDate) {
              setEndDate(approved.bill_date);
            }
            setTab('ledger');
            loadAll();
          }}
          onShowToast={onShowToast}
        />
      )}
    </div>
    </div>
  );
}

function Kpi({ title, value, sub, accent = 'text-[#282824]' }: { title: string; value: string; sub: string; accent?: string }) {
  return (
    <div className="bg-white rounded-xl border border-[#DEDFD8] p-4">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-[#63635D]">{title}</div>
      <div className={`text-[22px] font-bold tabular-nums mt-0.5 ${accent}`}>{value}</div>
      <div className="text-[12px] text-[#63635D]">{sub}</div>
    </div>
  );
}
