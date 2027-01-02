import { FormEvent, useEffect, useMemo, useState } from 'react';
import { api, API_BASE, getSession } from '../lib/backend';
import { Bell, Clock, Download, Flame, LocateFixed, MapPin, TrendingUp, UserPlus, Users } from 'lucide-react';
import type { Order } from '../types';
import { CafeLoader3D } from './CafeLoader3D';
import { DeliveryZoneMap } from './DeliveryZoneMap';

interface CafeStaffRow {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  role: 'CASHIER' | 'KITCHEN';
  is_active: boolean;
}

export function OwnerDashboardView({
  orders = [],
  orderHistory = [],
  onShowToast,
}: {
  orders?: Order[];
  orderHistory?: Order[];
  onShowToast: (msg: string, type?: 'success' | 'warning' | 'error' | 'info') => void;
}) {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState('');
  const [staff, setStaff] = useState<CafeStaffRow[]>([]);
  const [staffName, setStaffName] = useState('');
  const [staffEmail, setStaffEmail] = useState('');
  const [staffPassword, setStaffPassword] = useState('');
  const [staffRole, setStaffRole] = useState<'CASHIER' | 'KITCHEN'>('CASHIER');
  const [addingStaff, setAddingStaff] = useState(false);

  // Zomato-style Promotional Push Broadcast
  const [pushTitle, setPushTitle] = useState('');
  const [pushBody, setPushBody] = useState('');
  const [pushImage, setPushImage] = useState('');
  const [sendingPush, setSendingPush] = useState(false);

  // Delivery Zone, Charges & UPI state (configurable per cafe)
  const [outletSettingsCache, setOutletSettingsCache] = useState<any>(null);
  const [deliveryLat, setDeliveryLat] = useState('');
  const [deliveryLng, setDeliveryLng] = useState('');
  const [deliveryRadiusKm, setDeliveryRadiusKm] = useState(10);
  const [requireLocation, setRequireLocation] = useState(true);
  const [cafeUpiId, setCafeUpiId] = useState('');
  const [deliveryCharge, setDeliveryCharge] = useState(0);
  const [deliveryBaseKm, setDeliveryBaseKm] = useState(2);
  const [deliveryPerKmCharge, setDeliveryPerKmCharge] = useState(0);
  const [extraCharge, setExtraCharge] = useState(0);
  const [extraChargeLabel, setExtraChargeLabel] = useState('Packaging & Handling');
  const [freeDeliveryAbove, setFreeDeliveryAbove] = useState(0);
  const [allowCod, setAllowCod] = useState(true);
  const [savingZone, setSavingZone] = useState(false);
  const [detectingCafeLoc, setDetectingCafeLoc] = useState(false);
  const [locationLocked, setLocationLocked] = useState(false);
  const [mapQuery, setMapQuery] = useState('');
  const [searchingPlace, setSearchingPlace] = useState(false);

  const session = getSession();

  const loadDashboard = () => {
    if (!session?.outlet) return;
    api('/dashboard').then(setD).catch((e) => setErr(e.message));
    api('/auth/staff').then((rows) => setStaff(Array.isArray(rows) ? rows : [])).catch(() => undefined);
  };

  const loadSettings = () => {
    if (!session?.outlet) return;
    api('/settings')
      .then((s) => {
        if (!s) return;
        setOutletSettingsCache(s);
        const ui = s.ui_settings || {};
        if (ui.delivery_lat !== undefined && ui.delivery_lat !== null && ui.delivery_lat !== '') {
          setDeliveryLat(String(ui.delivery_lat));
        }
        if (ui.delivery_lng !== undefined && ui.delivery_lng !== null && ui.delivery_lng !== '') {
          setDeliveryLng(String(ui.delivery_lng));
          setLocationLocked(ui.delivery_lat !== undefined && ui.delivery_lat !== null && ui.delivery_lat !== '');
        }
        if (ui.delivery_radius_km !== undefined && Number.isFinite(Number(ui.delivery_radius_km))) {
          setDeliveryRadiusKm(Number(ui.delivery_radius_km));
        }
        if (typeof ui.require_location_for_delivery === 'boolean') {
          setRequireLocation(ui.require_location_for_delivery);
        }
        if (typeof s.upi_id === 'string') {
          setCafeUpiId(s.upi_id);
        }
        if (ui.delivery_charge !== undefined && Number.isFinite(Number(ui.delivery_charge))) {
          setDeliveryCharge(Number(ui.delivery_charge));
        }
        if (ui.delivery_base_km !== undefined && Number.isFinite(Number(ui.delivery_base_km))) {
          setDeliveryBaseKm(Number(ui.delivery_base_km));
        }
        if (ui.delivery_per_km_charge !== undefined && Number.isFinite(Number(ui.delivery_per_km_charge))) {
          setDeliveryPerKmCharge(Number(ui.delivery_per_km_charge));
        }
        if (ui.extra_charge !== undefined && Number.isFinite(Number(ui.extra_charge))) {
          setExtraCharge(Number(ui.extra_charge));
        }
        if (typeof ui.extra_charge_label === 'string' && ui.extra_charge_label.trim()) {
          setExtraChargeLabel(ui.extra_charge_label);
        }
        if (ui.free_delivery_above !== undefined && Number.isFinite(Number(ui.free_delivery_above))) {
          setFreeDeliveryAbove(Number(ui.free_delivery_above));
        }
        if (typeof ui.allow_cod === 'boolean') {
          setAllowCod(ui.allow_cod);
        }
      })
      .catch(() => undefined);
  };

  const load = () => {
    loadDashboard();
    loadSettings();
  };

  const handleDetectCafeLocation = () => {
    if (locationLocked) {
      onShowToast('Location is locked. Tap "Change location" first.', 'info');
      return;
    }
    if (!navigator.geolocation) {
      onShowToast('Geolocation is not supported on this device.', 'error');
      return;
    }
    setDetectingCafeLoc(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setDeliveryLat(pos.coords.latitude.toFixed(6));
        setDeliveryLng(pos.coords.longitude.toFixed(6));
        setDetectingCafeLoc(false);
        onShowToast('Cafe GPS location detected — click Save Delivery Zone.', 'success');
      },
      () => {
        setDetectingCafeLoc(false);
        onShowToast('Location permission denied. You can also enter Latitude & Longitude manually.', 'warning');
      },
      { enableHighAccuracy: true, timeout: 12000 }
    );
  };

  const handleMapPick = (lat: number, lng: number) => {
    setDeliveryLat(lat.toFixed(6));
    setDeliveryLng(lng.toFixed(6));
  };

  const handleSearchPlace = async () => {
    const q = mapQuery.trim();
    if (!q) return;
    setSearchingPlace(true);
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`);
      const rows = await res.json();
      if (Array.isArray(rows) && rows[0]) {
        handleMapPick(Number(rows[0].lat), Number(rows[0].lon));
        onShowToast('Place found — fine-tune the pin, then Save Delivery Zone.', 'success');
      } else {
        onShowToast('Place not found. Try a more specific address.', 'warning');
      }
    } catch {
      onShowToast('Could not search places right now.', 'error');
    } finally {
      setSearchingPlace(false);
    }
  };

  const handleSaveDeliveryZone = async (e: FormEvent) => {
    e.preventDefault();
    const latNum = deliveryLat.trim() === '' ? null : Number(deliveryLat);
    const lngNum = deliveryLng.trim() === '' ? null : Number(deliveryLng);
    if ((latNum !== null && !Number.isFinite(latNum)) || (lngNum !== null && !Number.isFinite(lngNum))) {
      onShowToast('Enter valid numeric Latitude and Longitude values.', 'warning');
      return;
    }
    const radius = Math.max(0.5, Math.min(50, Number(deliveryRadiusKm) || 10));
    setSavingZone(true);
    try {
      const base = outletSettingsCache || {
        name: session?.outlet?.name || 'Urban Crave',
        address: session?.outlet?.address || '',
        phone: session?.outlet?.phone || '',
        gstin: session?.outlet?.gstin || '',
        fssai: session?.outlet?.fssai || '',
        upi_id: session?.outlet?.upi_id || '',
        paper_width: session?.outlet?.paper_width || 80,
        default_gst_rate: session?.outlet?.default_gst_rate ?? 5,
        ui_settings: {},
      };
      await api('/settings', {
        method: 'PUT',
        json: {
          name: base.name,
          address: base.address || '',
          phone: base.phone || '',
          gstin: base.gstin || '',
          fssai: base.fssai || '',
          upi_id: cafeUpiId.trim(),
          paper_width: base.paper_width === 58 ? 58 : 80,
          default_gst_rate: Number(base.default_gst_rate ?? 5),
          ui_settings: {
            ...(base.ui_settings || {}),
            delivery_lat: latNum,
            delivery_lng: lngNum,
            delivery_radius_km: radius,
            require_location_for_delivery: requireLocation,
            delivery_charge: Math.max(0, Number(deliveryCharge) || 0),
            delivery_base_km: Math.max(0, Math.min(100, Number(deliveryBaseKm) || 0)),
            delivery_per_km_charge: Math.max(0, Math.min(500, Number(deliveryPerKmCharge) || 0)),
            extra_charge: Math.max(0, Number(extraCharge) || 0),
            extra_charge_label: extraChargeLabel.trim() || 'Packaging & Handling',
            free_delivery_above: Math.max(0, Number(freeDeliveryAbove) || 0),
            allow_cod: allowCod,
          },
        },
      });
      onShowToast(`Delivery & UPI settings saved (${radius} km)`, 'success');
      setLocationLocked(latNum !== null && lngNum !== null);
      window.dispatchEvent(new Event('cafe-cloud-state-updated'));
      loadSettings();
    } catch (e: any) {
      onShowToast(e?.message || 'Failed to save delivery zone', 'error');
    } finally {
      setSavingZone(false);
    }
  };

  const handleAddStaff = async (e: FormEvent) => {
    e.preventDefault();
    setAddingStaff(true);
    try {
      await api('/auth/staff', {
        method: 'POST',
        json: {
          name: staffName.trim(),
          email: staffEmail.trim(),
          password: staffPassword,
          role: staffRole,
        },
      });
      setStaffName('');
      setStaffEmail('');
      setStaffPassword('');
      onShowToast(`Added ${staffRole} staff account`, 'success');
      load();
    } catch (e: any) {
      onShowToast(e?.message || 'Failed to add staff', 'error');
    } finally {
      setAddingStaff(false);
    }
  };

  const toggleStaffActive = async (row: CafeStaffRow) => {
    try {
      await api(`/auth/staff/${row.id}`, {
        method: 'PATCH',
        json: { active: !row.is_active },
      });
      onShowToast(`${row.name} ${row.is_active ? 'deactivated' : 'activated'}`, 'info');
      load();
    } catch (e: any) {
      onShowToast(e?.message || 'Failed to update staff', 'error');
    }
  };

  useEffect(() => {
    load();
    const t = window.setInterval(loadDashboard, 15000);
    return () => window.clearInterval(t);
  }, [session?.outlet?.id]);

  const exportCsv = async () => {
    if (!session) return;
    const month = new Date().toISOString().slice(0, 7);
    const r = await fetch(`${API_BASE}/export/sales.csv?month=${month}`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    if (!r.ok) {
      onShowToast('Failed to export CSV', 'error');
      return;
    }
    const url = URL.createObjectURL(await r.blob());
    Object.assign(document.createElement('a'), { href: url, download: `sales-${month}.csv` }).click();
  };

  const allOrders = useMemo(() => {
    const map = new Map<string, Order>();
    for (const o of [...orderHistory, ...orders]) {
      if (o.serviceStatus !== 'canceled') {
        map.set(o.id, o);
      }
    }
    return Array.from(map.values());
  }, [orders, orderHistory]);

  // Peak customer hours (8 AM – 11 PM)
  const hourlyTraffic = useMemo(() => {
    const buckets: Array<{ hour: number; label: string; orders: number; guests: number; revenueCents: number }> = [];
    for (let h = 8; h <= 23; h++) {
      const suffix = h >= 12 ? 'PM' : 'AM';
      const h12 = h % 12 === 0 ? 12 : h % 12;
      buckets.push({ hour: h, label: `${h12} ${suffix}`, orders: 0, guests: 0, revenueCents: 0 });
    }
    for (const ord of allOrders) {
      const dt = new Date((ord as any).openedAt || (ord as any).createdAt);
      if (Number.isNaN(dt.getTime())) continue;
      const hr = dt.getHours();
      const idx = hr - 8;
      if (idx >= 0 && idx < buckets.length) {
        buckets[idx].orders += 1;
        buckets[idx].guests += Math.max(1, Number(ord.guestCount) || 1);
        buckets[idx].revenueCents += ord.totalDueCents || 0;
      }
    }
    const maxOrders = Math.max(1, ...buckets.map((b) => b.orders));
    const peak = buckets.reduce((best, cur) => (cur.orders > best.orders ? cur : best), buckets[0]);
    return { buckets, maxOrders, peak };
  }, [allOrders]);

  // Most selling items across POS history + live orders (with fallback to backend cloud top_items)
  const topSellingDishes = useMemo(() => {
    const byName = new Map<string, { name: string; qty: number; revenueCents: number }>();
    for (const ord of allOrders) {
      for (const line of ord.lines || []) {
        if (line.voided) continue;
        const key = String(line.nameSnapshot ?? (line as any).itemName ?? (line as any).name ?? '').trim();
        if (!key) continue;
        const cur = byName.get(key) || { name: key, qty: 0, revenueCents: 0 };
        cur.qty += line.quantity || 1;
        cur.revenueCents += line.lineTotalCents || (line.unitPriceCentsSnapshot || 0) * (line.quantity || 1);
        byName.set(key, cur);
      }
    }
    if (byName.size === 0 && Array.isArray(d?.top_items)) {
      for (const t of d.top_items) {
        const key = String(t?.name || '').trim();
        if (!key) continue;
        byName.set(key, {
          name: key,
          qty: Number(t.qty) || 1,
          revenueCents: Math.round((Number(t.revenue) || 0) * 100),
        });
      }
    }
    return Array.from(byName.values())
      .sort((a, b) => b.qty - a.qty || b.revenueCents - a.revenueCents)
      .slice(0, 8);
  }, [allOrders, d?.top_items]);

  if (!session?.outlet) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto w-full">
        <div className="p-8 max-w-xl mx-auto text-center text-[#6B584C]">
          Sign in as Outlet Owner to view live cloud dashboard, peak hours, top sellers, and GST CSV export.
        </div>
      </div>
    );
  }
  if (!d) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto w-full">
        {err ? <p className="p-6 text-[#AD3030]">{err}</p> : <CafeLoader3D label="Loading live dashboard…" />}
      </div>
    );
  }

  const maxSoldQty = Math.max(1, topSellingDishes[0]?.qty || 1);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto w-full">
      <div className="p-4 lg:p-6 max-w-[1440px] w-full mx-auto space-y-5 pb-16">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-[22px] font-bold text-[#2B1B12] flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-[#6E1414]" />
            Owner Live Dashboard
          </h1>
          <p className="text-[13px] text-[#6B584C]">{session.outlet.name} · Refreshes every 15s</p>
        </div>
        <button
          onClick={exportCsv}
          className="h-[40px] px-4 rounded-md bg-[#6E1414] text-white text-[13px] font-semibold flex items-center gap-2"
        >
          <Download className="w-4 h-4" />
          GST / Tally CSV (This Month)
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="bg-[#6E1414] text-white rounded-xl p-4">
          <div className="text-[12px] opacity-85">Today&apos;s Live Sales · {d.today.orders} orders</div>
          <div className="text-[28px] font-bold tabular-nums">₹{Number(d.today.total).toLocaleString('en-IN')}</div>
        </div>
        <div className="bg-white rounded-xl border border-[#E3D5BE] p-4">
          <div className="text-[12px] text-[#6B584C]">Cash Sales</div>
          <div className="text-[24px] font-bold tabular-nums text-[#2B1B12]">₹{Number(d.today.cash).toLocaleString('en-IN')}</div>
        </div>
        <div className="bg-white rounded-xl border border-[#E3D5BE] p-4">
          <div className="text-[12px] text-[#6B584C]">UPI Sales</div>
          <div className="text-[24px] font-bold tabular-nums text-[#2B1B12]">₹{Number(d.today.upi).toLocaleString('en-IN')}</div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="bg-white rounded-xl border border-[#E3D5BE] divide-y divide-[#E3D5BE]">
          <div className="px-4 py-3 font-semibold text-[14px]">Top Items Today</div>
          {d.top_items.length === 0 ? (
            <p className="p-4 text-[13px] text-[#6B584C]">No paid items yet today.</p>
          ) : (
            d.top_items.map((t: any) => (
              <div key={t.name} className="px-4 py-2.5 flex justify-between text-[13px]">
                <span>{t.name} ×{t.qty}</span>
                <b className="tabular-nums">₹{Number(t.revenue).toLocaleString('en-IN')}</b>
              </div>
            ))
          )}
        </div>

        <div className="bg-white rounded-xl border border-[#E3D5BE] divide-y divide-[#E3D5BE]">
          <div className="px-4 py-3 font-semibold text-[14px]">Monthly Net Profit</div>
          <div className="px-4 py-2.5 flex justify-between text-[13px]"><span>Total Sales</span><b>₹{Number(d.month.sales).toLocaleString('en-IN')}</b></div>
          <div className="px-4 py-2.5 flex justify-between text-[13px]"><span>Total Expenses</span><b className="text-[#AD3030]">−₹{Number(d.month.expenses).toLocaleString('en-IN')}</b></div>
          <div className="px-4 py-3 flex justify-between text-[15px] font-bold bg-[#FAF6EE]">
            <span>Net Profit</span>
            <span className={d.month.net_profit >= 0 ? 'text-[#256044]' : 'text-[#AD3030]'}>
              ₹{Number(d.month.net_profit).toLocaleString('en-IN')}
            </span>
          </div>
        </div>
      </div>

      {/* Peak Customer Hours & Most Selling Items */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white rounded-xl border border-[#E3D5BE] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="font-semibold text-[14px] text-[#2B1B12] flex items-center gap-1.5">
              <Clock className="w-4 h-4 text-[#6E1414]" />
              <span>Peak Customer Hours</span>
            </div>
            {hourlyTraffic.peak.orders > 0 && (
              <span className="px-2.5 py-0.5 rounded-full bg-[#FDF4E7] border border-[#E3D5BE] text-[11px] font-bold text-[#6E1414]">
                Busiest: {hourlyTraffic.peak.label} ({hourlyTraffic.peak.orders} orders · {hourlyTraffic.peak.guests} guests)
              </span>
            )}
          </div>
          {allOrders.length === 0 ? (
            <p className="text-[13px] text-[#6B584C] py-6 text-center">
              Customer rush-hour data will appear here as orders come in.
            </p>
          ) : (
            <div className="flex items-end gap-1.5 h-36 pt-4">
              {hourlyTraffic.buckets.map((b) => {
                const pct = Math.round((b.orders / hourlyTraffic.maxOrders) * 100);
                const isPeak = b.orders > 0 && b.hour === hourlyTraffic.peak.hour;
                return (
                  <div
                    key={b.hour}
                    className="flex-1 flex flex-col items-center gap-1 h-full justify-end group"
                    title={`${b.label}: ${b.orders} orders, ${b.guests} guests`}
                  >
                    <span className="text-[10px] font-semibold tabular-nums text-[#6B584C] opacity-80">
                      {b.orders > 0 ? b.orders : ''}
                    </span>
                    <div
                      className={`w-full rounded-t transition-all ${
                        isPeak
                          ? 'bg-[#6E1414]'
                          : b.orders > 0
                          ? 'bg-[#D4AF63]'
                          : 'bg-[#F2E9D8]'
                      }`}
                      style={{ height: `${Math.max(b.orders > 0 ? 12 : 4, pct)}%` }}
                    />
                    <span className="text-[9px] text-[#6B584C] whitespace-nowrap">
                      {b.hour % 2 === 0 ? b.label.replace(' ', '') : ''}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="bg-white rounded-xl border border-[#E3D5BE] overflow-hidden">
          <div className="px-4 py-3 border-b border-[#E3D5BE] font-semibold text-[14px] text-[#2B1B12] flex items-center justify-between">
            <span className="flex items-center gap-1.5">
              <Flame className="w-4 h-4 text-[#6E1414]" />
              <span>Most Selling Dishes</span>
            </span>
            <span className="text-[11px] font-semibold text-[#6B584C]">Auto-prioritized in Register</span>
          </div>
          {topSellingDishes.length === 0 ? (
            <p className="p-4 text-[13px] text-[#6B584C]">No dishes sold yet.</p>
          ) : (
            <div className="divide-y divide-[#E3D5BE]">
              {topSellingDishes.map((item, idx) => {
                const pct = Math.round((item.qty / maxSoldQty) * 100);
                return (
                  <div key={item.name} className="px-4 py-2.5 space-y-1">
                    <div className="flex items-center justify-between text-[13px] gap-2">
                      <span className="font-medium text-[#2B1B12] truncate">
                        <span className="text-[#B88635] font-bold mr-1.5">#{idx + 1}</span>
                        {item.name}
                      </span>
                      <span className="shrink-0 tabular-nums text-[12px]">
                        <b className="text-[#6E1414]">{item.qty} sold</b>
                        <span className="text-[#6B584C] ml-2">
                          ₹{Math.round(item.revenueCents / 100).toLocaleString('en-IN')}
                        </span>
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-[#FAF6EE] overflow-hidden">
                      <div
                        className="h-full rounded-full bg-[#6E1414]"
                        style={{ width: `${Math.max(8, pct)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="bg-white rounded-xl border border-[#E3D5BE] divide-y divide-[#E3D5BE]">
        <div className="px-4 py-3 font-semibold text-[14px]">Void Log (Today)</div>
        {d.voids.length === 0 ? (
          <p className="p-4 text-[13px] text-[#6B584C]">No post-KOT voids today.</p>
        ) : (
          d.voids.map((v: any, idx: number) => (
            <div key={idx} className="px-4 py-2.5 flex justify-between text-[13px] gap-2">
              <span>{v.qty}× {v.item} — &ldquo;{v.reason}&rdquo;</span>
              <span className="font-semibold tabular-nums text-[#AD3030]">₹{v.amount}</span>
            </div>
          ))
        )}
      </div>

      {/* Delivery Zone & Order Range (Admin Configurable) */}
      <form
        onSubmit={handleSaveDeliveryZone}
        className="bg-white rounded-xl border border-[#E3D5BE] overflow-hidden"
      >
        <div className="px-4 py-3 bg-[#FAF6EE] border-b border-[#E3D5BE] flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2 font-semibold text-[14px] text-[#2B1B12]">
            <MapPin className="w-4 h-4 text-[#6E1414]" />
            <span>Delivery Zone, Extra Charges &amp; Direct UPI</span>
          </div>
          <button
            type="button"
            onClick={handleDetectCafeLocation}
            disabled={detectingCafeLoc || locationLocked}
            className="h-8 px-3 rounded-lg border border-[#E3D5BE] bg-white hover:bg-[#FDF4E7] text-[#6E1414] text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <LocateFixed className="w-3.5 h-3.5" />
            <span>{detectingCafeLoc ? 'Detecting…' : 'Use Cafe GPS Location'}</span>
          </button>
        </div>

        <div className="p-4 space-y-4 text-[13px]">
          {/* Cafe location map: pin = where the delivery range starts */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div>
                <div className="text-[12px] font-bold uppercase tracking-wider text-[#2B1B12]">Cafe location on map</div>
                <p className="text-[12px] text-[#6B584C]">
                  {locationLocked
                    ? 'Delivery range starts from this fixed pin.'
                    : 'Search an address, tap the map or drag the pin to where your cafe is.'}
                </p>
              </div>
              {locationLocked ? (
                <button
                  type="button"
                  onClick={() => setLocationLocked(false)}
                  className="h-8 px-3 rounded-lg border border-[#E3D5BE] bg-white hover:bg-[#FDF4E7] text-[#6E1414] text-[12px] font-semibold cursor-pointer"
                >
                  Change location
                </button>
              ) : (
                deliveryLat.trim() !== '' && deliveryLng.trim() !== '' && (
                  <button
                    type="button"
                    onClick={() => setLocationLocked(true)}
                    className="h-8 px-3 rounded-lg bg-[#6E1414] text-white text-[12px] font-semibold cursor-pointer"
                  >
                    Lock pin here
                  </button>
                )
              )}
            </div>
            {!locationLocked && (
              <div className="flex gap-2">
                <input
                  type="text"
                  value={mapQuery}
                  onChange={(e) => setMapQuery(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleSearchPlace(); } }}
                  placeholder="Search cafe address or area…"
                  className="flex-1 h-10 px-3 rounded-lg border border-[#E3D5BE]"
                />
                <button
                  type="button"
                  onClick={handleSearchPlace}
                  disabled={searchingPlace}
                  className="h-10 px-4 rounded-lg bg-[#FDF4E7] border border-[#E3D5BE] text-[#6E1414] font-semibold cursor-pointer"
                >
                  {searchingPlace ? 'Searching…' : 'Search'}
                </button>
              </div>
            )}
            <DeliveryZoneMap
              lat={deliveryLat.trim() === '' || !Number.isFinite(Number(deliveryLat)) ? null : Number(deliveryLat)}
              lng={deliveryLng.trim() === '' || !Number.isFinite(Number(deliveryLng)) ? null : Number(deliveryLng)}
              radiusKm={Math.max(0.5, Number(deliveryRadiusKm) || 10)}
              locked={locationLocked}
              onPick={handleMapPick}
            />
            {deliveryLat.trim() === '' && (
              <p className="text-[12px] text-[#825400] bg-[#FFF2D1] rounded-lg px-3 py-2">
                No cafe location set yet — the delivery range is not enforced until you place the pin and save.
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                Cafe Latitude
              </label>
              <input
                type="text"
                placeholder="e.g. 12.971599"
                value={deliveryLat}
                readOnly={locationLocked}
                onChange={(e) => setDeliveryLat(e.target.value)}
                className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE] tabular-nums read-only:bg-[#FAF6EE] read-only:text-[#6B584C]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                Cafe Longitude
              </label>
              <input
                type="text"
                placeholder="e.g. 77.594566"
                value={deliveryLng}
                readOnly={locationLocked}
                onChange={(e) => setDeliveryLng(e.target.value)}
                className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE] tabular-nums read-only:bg-[#FAF6EE] read-only:text-[#6B584C]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                Delivery Radius (km)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={1}
                  max={50}
                  step={1}
                  value={deliveryRadiusKm}
                  onChange={(e) => setDeliveryRadiusKm(Number(e.target.value))}
                  className="flex-1 accent-[#6E1414]"
                />
                <input
                  type="number"
                  min={1}
                  max={50}
                  step={0.5}
                  value={deliveryRadiusKm}
                  onChange={(e) => setDeliveryRadiusKm(Number(e.target.value))}
                  className="w-16 h-10 px-2 rounded-lg border border-[#E3D5BE] text-center font-bold tabular-nums"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 pt-2 border-t border-[#E3D5BE]/70">
            <div className="space-y-1 lg:col-span-2">
              <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                Owner UPI ID (Direct Customer Pay)
              </label>
              <input
                type="text"
                placeholder="e.g. urbancrave@upi"
                value={cafeUpiId}
                onChange={(e) => setCafeUpiId(e.target.value)}
                className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                Base Delivery Fee (₹)
              </label>
              <input
                type="number"
                min={0}
                max={500}
                value={deliveryCharge}
                onChange={(e) => setDeliveryCharge(Number(e.target.value))}
                className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE] tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                Free Delivery Above (₹)
              </label>
              <input
                type="number"
                min={0}
                max={10000}
                placeholder="0 = always"
                value={freeDeliveryAbove}
                onChange={(e) => setFreeDeliveryAbove(Number(e.target.value))}
                className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE] tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                Extra / Packing Fee (₹)
              </label>
              <input
                type="number"
                min={0}
                max={500}
                value={extraCharge}
                onChange={(e) => setExtraCharge(Number(e.target.value))}
                className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE] tabular-nums"
              />
            </div>
          </div>

          {/* Distance-based (km-wise) incremental delivery pricing */}
          <div className="p-3.5 rounded-xl bg-[#FAF6EE] border border-[#E3D5BE] space-y-2.5">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div>
                <p className="text-[12px] font-bold text-[#2B1B12]">Distance-Wise Delivery Charge (km increment)</p>
                <p className="text-[11px] text-[#6B584C]">
                  Charge the Base Fee up to the included km, then add an incremental fee for each extra km. Set ₹0/km for a flat fee.
                </p>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                  Base Distance Included (km)
                </label>
                <input
                  type="number"
                  min={0}
                  max={50}
                  step={0.5}
                  value={deliveryBaseKm}
                  onChange={(e) => setDeliveryBaseKm(Math.max(0, Number(e.target.value) || 0))}
                  className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE] bg-white tabular-nums"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                  Extra Charge per km (₹ / km)
                </label>
                <input
                  type="number"
                  min={0}
                  max={500}
                  step={1}
                  value={deliveryPerKmCharge}
                  onChange={(e) => setDeliveryPerKmCharge(Math.max(0, Number(e.target.value) || 0))}
                  className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE] bg-white tabular-nums"
                />
              </div>
            </div>
            {deliveryPerKmCharge > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px]">
                <span className="font-semibold text-[#6B584C] mr-1">Preview:</span>
                {(() => {
                  const baseFee = Math.max(0, Number(deliveryCharge) || 0);
                  const baseKm = Math.max(0, Number(deliveryBaseKm) || 0);
                  const perKm = Math.max(0, Number(deliveryPerKmCharge) || 0);
                  const maxKm = Math.min(Math.ceil(Math.max(1, deliveryRadiusKm)), Math.ceil(baseKm) + 5);
                  const chips: { label: string; fee: number }[] = [];
                  if (baseKm > 0) chips.push({ label: `0–${baseKm} km`, fee: baseFee });
                  const startStep = Math.floor(baseKm) + 1;
                  for (let km = startStep; km <= maxKm; km++) {
                    const extra = Math.max(0, Math.ceil(km - baseKm));
                    chips.push({ label: `${km} km`, fee: Math.round((baseFee + extra * perKm) * 100) / 100 });
                  }
                  return chips.map((c) => (
                    <span
                      key={c.label}
                      className="px-2 py-0.5 rounded-full bg-white border border-[#E3D5BE] text-[#2B1B12] font-medium tabular-nums"
                    >
                      {c.label}: <b className="text-[#6E1414]">₹{c.fee}</b>
                    </span>
                  ));
                })()}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                Extra Charge Label
              </label>
              <input
                type="text"
                placeholder="Packaging & Handling"
                value={extraChargeLabel}
                onChange={(e) => setExtraChargeLabel(e.target.value)}
                className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE]"
              />
            </div>
            <div className="flex items-end pb-2">
              <label className="inline-flex items-center gap-2 text-[13px] text-[#2B1B12] cursor-pointer">
                <input
                  type="checkbox"
                  checked={allowCod}
                  onChange={(e) => setAllowCod(e.target.checked)}
                  className="w-4 h-4 accent-[#6E1414]"
                />
                <span>Allow <b>Cash on Delivery (COD)</b> (Cashier calls customer to confirm)</span>
              </label>
            </div>
          </div>

          <div className="flex items-center justify-between flex-wrap gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-[13px] text-[#2B1B12] cursor-pointer">
              <input
                type="checkbox"
                checked={requireLocation}
                onChange={(e) => setRequireLocation(e.target.checked)}
                className="w-4 h-4 accent-[#6E1414]"
              />
              <span>Require customer GPS location &amp; enforce <b>{deliveryRadiusKm} km</b> range for online orders</span>
            </label>
            <button
              type="submit"
              disabled={savingZone}
              className="h-10 px-5 rounded-lg bg-[#6E1414] hover:bg-[#550E0E] disabled:opacity-60 text-white font-semibold cursor-pointer"
            >
              {savingZone ? 'Saving…' : 'Save Delivery & Payment Settings'}
            </button>
          </div>
        </div>
      </form>

      {/* Cafe Admin Staff Management (strictly CASHIER & KITCHEN scoped to this cafe_id) */}
      <div className="bg-white rounded-xl border border-[#E3D5BE] overflow-hidden">
        <div className="px-4 py-3 bg-[#FAF6EE] border-b border-[#E3D5BE] flex items-center gap-2 font-semibold text-[14px]">
          <Users className="w-4 h-4 text-[#6E1414]" />
          <span>Cafe Staff Accounts (Cashier &amp; Kitchen)</span>
        </div>
        <form onSubmit={handleAddStaff} className="p-4 grid grid-cols-1 sm:grid-cols-5 gap-2.5 border-b border-[#E3D5BE]">
          <input
            type="text"
            required
            placeholder="Full Name"
            value={staffName}
            onChange={(e) => setStaffName(e.target.value)}
            className="h-10 px-3 rounded-lg border border-[#E3D5BE] text-[13px]"
          />
          <input
            type="email"
            required
            placeholder="staff@cafe.in"
            value={staffEmail}
            onChange={(e) => setStaffEmail(e.target.value)}
            className="h-10 px-3 rounded-lg border border-[#E3D5BE] text-[13px]"
          />
          <input
            type="password"
            required
            minLength={8}
            placeholder="Temp Password"
            value={staffPassword}
            onChange={(e) => setStaffPassword(e.target.value)}
            className="h-10 px-3 rounded-lg border border-[#E3D5BE] text-[13px]"
          />
          <select
            value={staffRole}
            onChange={(e) => setStaffRole(e.target.value as 'CASHIER' | 'KITCHEN')}
            className="h-10 px-3 rounded-lg border border-[#E3D5BE] bg-white text-[13px] font-semibold"
          >
            <option value="CASHIER">CASHIER</option>
            <option value="KITCHEN">KITCHEN</option>
          </select>
          <button
            type="submit"
            disabled={addingStaff}
            className="h-10 px-3 rounded-lg bg-[#6E1414] hover:bg-[#550E0E] text-white text-[13px] font-semibold inline-flex items-center justify-center gap-1.5"
          >
            <UserPlus className="w-4 h-4" />
            Add Staff
          </button>
        </form>
        <div className="divide-y divide-[#E3D5BE]">
          {staff.length === 0 ? (
            <p className="p-4 text-[13px] text-[#6B584C]">No Cashier or Kitchen accounts added yet.</p>
          ) : (
            staff.map((row) => (
              <div key={row.id} className="px-4 py-2.5 flex items-center justify-between gap-2 text-[13px]">
                <div>
                  <span className="font-semibold text-[#2B1B12]">{row.name}</span>
                  <span className="text-[#6B584C] ml-2">{row.email}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-[#FDF4E7] text-[#6E1414] border border-[#E3D5BE]">
                    {row.role}
                  </span>
                  <button
                    type="button"
                    onClick={() => toggleStaffActive(row)}
                    className={`px-2.5 py-1 rounded-lg text-[12px] font-semibold border ${
                      row.is_active
                        ? 'border-[#E3D5BE] text-[#6B584C] hover:text-red-600'
                        : 'border-emerald-300 bg-emerald-50 text-emerald-700'
                    }`}
                  >
                    {row.is_active ? 'Disable' : 'Enable'}
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Zomato-Style Customer Push Notification Broadcast */}
      <div className="bg-white rounded-xl border border-[#E3D5BE] overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E3D5BE] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Bell className="w-4 h-4 text-[#6E1414]" />
            <h2 className="font-semibold text-[15px]">Send App Offer Notification (Push Broadcast)</h2>
          </div>
          <span className="text-[11px] font-semibold text-[#6B584C]">Firebase FCM</span>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!pushTitle.trim() || !pushBody.trim()) return;
            setSendingPush(true);
            try {
              const res = await api('/auth/notifications/broadcast', {
                method: 'POST',
                json: {
                  title: pushTitle.trim(),
                  body: pushBody.trim(),
                  image_url: pushImage.trim(),
                  deep_link: '#/menu',
                },
              });
              onShowToast(
                `Push sent to ${res.sent ?? 0} / ${res.targeted_devices ?? 0} customer devices`,
                (res.sent ?? 0) > 0 ? 'success' : 'info'
              );
              setPushTitle('');
              setPushBody('');
              setPushImage('');
            } catch (ex: any) {
              onShowToast(ex?.message || 'Unable to send push broadcast', 'error');
            } finally {
              setSendingPush(false);
            }
          }}
          className="p-4 grid grid-cols-1 md:grid-cols-2 gap-3 bg-[#FAF6EC]/60"
        >
          <input
            required
            placeholder="Catchy title (e.g. Rainy evening? Hot Pizza 20% OFF 🍕)"
            value={pushTitle}
            onChange={(e) => setPushTitle(e.target.value)}
            className="h-10 px-3 rounded-lg border border-[#E3D5BE] bg-white text-[13px]"
          />
          <input
            placeholder="Optional food photo URL (https://...)"
            value={pushImage}
            onChange={(e) => setPushImage(e.target.value)}
            className="h-10 px-3 rounded-lg border border-[#E3D5BE] bg-white text-[13px]"
          />
          <input
            required
            placeholder="Message body (e.g. Order Wood-Fired Margherita now & get free delivery!)"
            value={pushBody}
            onChange={(e) => setPushBody(e.target.value)}
            className="h-10 px-3 rounded-lg border border-[#E3D5BE] bg-white text-[13px] md:col-span-2"
          />
          <div className="md:col-span-2 flex items-center justify-between gap-2">
            <span className="text-[11.5px] text-[#6B584C]">
              Tapping the notification opens your Menu directly inside the Urban Crave Android app.
            </span>
            <button
              type="submit"
              disabled={sendingPush}
              className="h-10 px-4 rounded-lg bg-[#6E1414] hover:bg-[#550E0E] disabled:opacity-60 text-white text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <Bell className="w-4 h-4" />
              {sendingPush ? 'Sending…' : 'Send to All App Users'}
            </button>
          </div>
        </form>
      </div>
      </div>
    </div>
  );
}
