import { useEffect, useRef, useState } from 'react';
import { api, BackendSession, getSession, mapBackendOrderToPosOrder, setSession, wsUrl } from '../lib/backend';
import { playKotAlert, playOrderAlert, sendPushNotification } from '../lib/alerts';
import { buildKot } from '../lib/escpos';
import { isPrinterReady, printBytes } from '../lib/printer';
import type { Order, RestaurantSettings } from '../types';

interface Incoming {
  id: string;
  customer_name: string;
  customer_phone?: string;
  total: number;
  source: string;
  table: string | null;
  payment_method?: 'UPI' | 'COD' | string;
  delivery_address?: string;
  upi_ref?: string;
  items: { name: string; qty: number }[];
}

function chime() {
  try {
    const ctx = new AudioContext();
    [880, 1175, 880, 1175].forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f;
      o.connect(g);
      g.connect(ctx.destination);
      g.gain.setValueAtTime(0.3, ctx.currentTime + i * 0.25);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.25 + 0.22);
      o.start(ctx.currentTime + i * 0.25);
      o.stop(ctx.currentTime + i * 0.25 + 0.25);
    });
  } catch { /* audio blocked before gesture */ }
}

export function IncomingOrdersBanner({
  session,
  settings,
  activeNav,
  onViewOrders,
  onAcceptOrder,
  onShowToast,
}: {
  session: BackendSession | null;
  settings: RestaurantSettings;
  activeNav?: string;
  onViewOrders?: () => void;
  onAcceptOrder: (order: Order) => void;
  onShowToast: (msg: string, type?: 'success' | 'warning' | 'error' | 'info') => void;
}) {
  const [list, setList] = useState<Incoming[]>([]);
  const [minimized, setMinimized] = useState(false);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const cbRef = useRef({ onAcceptOrder, onShowToast });
  cbRef.current = { onAcceptOrder, onShowToast };

  useEffect(() => {
    if (!session?.outlet || session.role === 'CUSTOMER') return;
    let ws: WebSocket | null = null;
    let stop = false;
    let ping = 0;
    let retryTimer = 0;
    let pollTimer = 0;
    let failures = 0;

    let knownIds = new Set<string>();
    let initialized = false;

    // Fetch any existing PENDING_ACCEPT online orders (so Cashier ALWAYS sees them even after refresh!)
    const fetchPending = async () => {
      try {
        const rows = await api('/orders?status=PENDING_ACCEPT');
        if (stop || !Array.isArray(rows)) return;
        const mapped: Incoming[] = rows.map((o: any) => ({
          id: o.id,
          customer_name: o.customer_name || (o.table_label ? `Table ${o.table_label} Guest` : 'Online Guest'),
          customer_phone: o.customer_phone || '',
          total: Number(o.total) || 0,
          source: o.source || 'WEB',
          table: o.table_label || null,
          payment_method:
            o.payment_method ||
            (o.table_label
              ? 'DINE_IN'
              : Array.isArray(o.payments) && o.payments.length > 0
              ? 'UPI'
              : 'COD'),
          delivery_address: o.delivery_address || '',
          upi_ref: o.upi_ref || '',
          items: (o.items || []).map((i: any) => ({ name: i.name, qty: i.qty })),
        }));
        const newlyArrived = initialized ? mapped.filter((m) => !knownIds.has(m.id)) : [];
        if (newlyArrived.length > 0) {
          playOrderAlert();
          const first = newlyArrived[0];
          sendPushNotification(
            `New ${first.payment_method || 'Online'} Order · ₹${first.total}`,
            `${first.customer_name} · ${first.items.map((i) => `${i.qty}× ${i.name}`).join(', ')}`,
            `order-${first.id}`
          );
        }
        knownIds = new Set(mapped.map((m) => m.id));
        initialized = true;
        setList((prev) => {
          const byId = new Map(prev.map((x) => [x.id, x]));
          for (const m of mapped) {
            const existing = byId.get(m.id);
            byId.set(m.id, existing ? { ...m, ...existing } : m);
          }
          // Keep only IDs still pending on server
          const validIds = new Set(mapped.map((m) => m.id));
          return Array.from(byId.values()).filter((x) => validIds.has(x.id));
        });
      } catch {
        // ignore transient network errors
      }
    };

    fetchPending();
    pollTimer = window.setInterval(fetchPending, 12_000);
    const connect = () => {
      if (stop) return;
      const freshToken = getSession()?.token || session.token;
      if (!freshToken) return;
      let opened = false;
      ws = new WebSocket(wsUrl(freshToken));
      ws.onmessage = (m) => {
        const { event, data } = JSON.parse(m.data);
        if (event === 'order.new') {
          knownIds.add(data.id);
          setList((l) => (l.some((x) => x.id === data.id) ? l : [data, ...l]));
          setMinimized(false);
          window.dispatchEvent(new Event('cafe-pending-orders-changed'));
          playOrderAlert();
          sendPushNotification(
            `New ${data.payment_method || 'Online'} Order · ₹${data.total}`,
            `${data.customer_name}${data.table ? ` · Table ${data.table}` : ''} · ${(data.items || []).map((i: any) => `${i.qty}× ${i.name}`).join(', ')}`,
            `order-${data.id}`
          );
        }
        if (event === 'order.accepted') {
          setList((l) => l.filter((x) => x.id !== data.id));
          if (data?.id && Array.isArray(data.items)) {
            cbRef.current.onAcceptOrder(mapBackendOrderToPosOrder(data));
          }
        } else if (event === 'order.updated' && data.status !== 'PENDING_ACCEPT') {
          setList((l) => l.filter((x) => x.id !== data.id));
        }
        if (event === 'kds.ready') {
          playKotAlert();
          const label = data.table_label ? `Table ${data.table_label}` : data.bill_no || `KOT #${data.kot_no}`;
          sendPushNotification('Kitchen Ready!', `${label} is ready for pickup`, `kds-${data.kot_no || label}`);
          cbRef.current.onShowToast(`Kitchen Ready: ${label} is ready for pickup!`, 'success');
        }
        if (event === 'menu.stock_changed') {
          cbRef.current.onShowToast(
            `${data.name} marked ${data.available ? 'Back in Stock' : 'OUT OF STOCK (86)'} by Kitchen`,
            data.available ? 'info' : 'warning'
          );
        }
      };
      ws.onopen = () => {
        opened = true;
        failures = 0;
        ping = window.setInterval(() => ws && ws.readyState === 1 && ws.send('ping'), 25_000);
      };
      ws.onclose = (ev) => {
        window.clearInterval(ping);
        if (ev.code === 4401 || ev.code === 4403) {
          setSession(null);
          return;
        }
        if (stop) return;
        if (!opened) {
          failures += 1;
          if (failures >= 4) return;
        }
        const delay = Math.min(30_000, 3000 * Math.pow(2, failures));
        retryTimer = window.setTimeout(connect, delay);
      };
    };
    connect();
    return () => {
      stop = true;
      window.clearInterval(ping);
      window.clearInterval(pollTimer);
      window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [session?.token, session?.outlet?.id, session?.role]);

  const accept = async (inc: Incoming) => {
    if (busyIds[inc.id]) return;
    setBusyIds((b) => ({ ...b, [inc.id]: true }));
    try {
      const r = await api(`/orders/${inc.id}/accept`, { method: 'POST' });
      const order = mapBackendOrderToPosOrder({
        ...r,
        source: r.source || inc.source,
        table_label: r.table_label ?? inc.table,
        payment_method: r.payment_method || inc.payment_method,
        delivery_address: r.delivery_address || inc.delivery_address,
        upi_ref: r.upi_ref || inc.upi_ref,
      });
      cbRef.current.onAcceptOrder(order);
      if (isPrinterReady() && r.kot) {
        printBytes(buildKot(order, order.lines, settings, r.kot.kot_no)).catch(() => undefined);
      }
      cbRef.current.onShowToast(`${inc.source} order accepted & KOT sent`, 'success');
      setList((l) => l.filter((x) => x.id !== inc.id));
      window.dispatchEvent(new Event('cafe-pending-orders-changed'));
    } catch (e: any) {
      if (e?.status === 409) {
        setList((l) => l.filter((x) => x.id !== inc.id));
        window.dispatchEvent(new Event('cafe-pending-orders-changed'));
        cbRef.current.onShowToast('Order was already accepted or rejected', 'info');
      } else {
        cbRef.current.onShowToast((e as Error).message, 'error');
      }
    } finally {
      setBusyIds((b) => {
        const next = { ...b };
        delete next[inc.id];
        return next;
      });
    }
  };

  const reject = async (inc: Incoming) => {
    if (busyIds[inc.id]) return;
    const reason = prompt('Reason for rejecting order:') ?? '';
    setBusyIds((b) => ({ ...b, [inc.id]: true }));
    try {
      await api(`/orders/${inc.id}/reject?reason=${encodeURIComponent(reason)}`, { method: 'POST' });
      setList((l) => l.filter((x) => x.id !== inc.id));
      window.dispatchEvent(new Event('cafe-pending-orders-changed'));
    } catch (e: any) {
      if (e?.status === 409) {
        setList((l) => l.filter((x) => x.id !== inc.id));
        window.dispatchEvent(new Event('cafe-pending-orders-changed'));
      } else {
        cbRef.current.onShowToast((e as Error).message, 'error');
      }
    } finally {
      setBusyIds((b) => {
        const next = { ...b };
        delete next[inc.id];
        return next;
      });
    }
  };

  // Already viewing the dedicated Incoming Orders panel on the Orders page
  if (!list.length || activeNav === 'orders') return null;

  if (minimized) {
    return (
      <div className="fixed bottom-4 right-4 z-40">
        <button
          type="button"
          onClick={() => setMinimized(false)}
          className="h-11 px-4 rounded-full bg-[#6E1414] hover:bg-[#550E0E] text-white text-[13px] font-bold shadow-xl border-2 border-[#FFF2D1] flex items-center gap-2 cursor-pointer"
        >
          <span className="w-2.5 h-2.5 rounded-full bg-[#F5B700] animate-pulse" />
          <span>
            {list.length} Incoming {list.length === 1 ? 'Order' : 'Orders'}
          </span>
        </button>
      </div>
    );
  }

  const o = list[0];
  const remaining = list.length - 1;

  return (
    <div className="fixed bottom-4 right-4 z-40 w-[calc(100vw-2rem)] max-w-md">
      <div className="bg-[#FFF2D1] border-2 border-[#825400] rounded-xl shadow-2xl overflow-hidden">
        <div className="px-3.5 py-2 bg-[#825400] text-white flex items-center justify-between gap-2 text-[12px] font-bold">
          <span>
            Incoming {o.table ? `Table ${o.table} QR` : 'Phone'} Order
            {list.length > 1 ? ` (1 of ${list.length})` : ''}
          </span>
          <div className="flex items-center gap-2">
            {onViewOrders && (
              <button
                type="button"
                onClick={onViewOrders}
                className="underline hover:text-[#FFF2D1] cursor-pointer"
              >
                View All ({list.length})
              </button>
            )}
            <button
              type="button"
              onClick={() => setMinimized(true)}
              className="px-2 py-0.5 rounded bg-white/15 hover:bg-white/25 cursor-pointer"
            >
              Hide
            </button>
          </div>
        </div>

        <div className="p-3.5 space-y-2.5">
          <div className="text-[13px] text-[#2B1B12] space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <b>{o.customer_name}</b>
              {' · '}
              <b className="text-[#6E1414] tabular-nums">₹{o.total}</b>
              {o.table ? (
                <span className="px-2 py-0.5 rounded-full bg-[#6E1414] text-white text-[11px] font-bold">
                  Dine-In · {o.table}
                </span>
              ) : o.payment_method === 'COD' ? (
                <span className="px-2 py-0.5 rounded-full bg-[#AD3030] text-white text-[11px] font-bold">
                  COD · Call to Confirm
                </span>
              ) : o.payment_method === 'UPI' ? (
                <span className="px-2 py-0.5 rounded-full bg-[#256044] text-white text-[11px] font-bold">
                  UPI Direct{o.upi_ref ? ` (${o.upi_ref})` : ''}
                </span>
              ) : null}
            </div>
            <div className="text-[12px] text-[#6B584C]">
              {o.items.map((i) => `${i.qty}× ${i.name}`).join(', ')}
            </div>
            {(o.customer_phone || o.delivery_address) && (
              <div className="text-[12px] text-[#2B1B12] flex items-center gap-2 flex-wrap">
                {o.customer_phone && (
                  <a
                    href={`tel:${o.customer_phone}`}
                    className="font-bold text-[#6E1414] underline"
                  >
                    Call {o.customer_phone}
                  </a>
                )}
                {o.delivery_address && (
                  <span className="text-[#6B584C] truncate max-w-[240px]">· {o.delivery_address}</span>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              disabled={Boolean(busyIds[o.id])}
              onClick={() => accept(o)}
              className="flex-1 h-9 px-3 bg-[#6E1414] hover:bg-[#550E0E] disabled:opacity-50 text-white rounded-lg text-[12px] font-bold cursor-pointer"
            >
              {busyIds[o.id] ? 'Sending…' : o.table ? 'Confirm & KOT' : o.payment_method === 'COD' ? 'Confirmed & KOT' : 'Accept & KOT'}
            </button>
            <button
              type="button"
              disabled={Boolean(busyIds[o.id])}
              onClick={() => reject(o)}
              className="h-9 px-3 bg-[#AD3030] hover:bg-[#8E2424] disabled:opacity-50 text-white rounded-lg text-[12px] font-semibold cursor-pointer"
            >
              Reject
            </button>
          </div>

          {remaining > 0 && onViewOrders && (
            <button
              type="button"
              onClick={onViewOrders}
              className="w-full pt-1.5 border-t border-[#825400]/20 text-[12px] font-semibold text-[#6E1414] hover:underline text-center cursor-pointer"
            >
              +{remaining} more pending {remaining === 1 ? 'order' : 'orders'} — Open Orders View →
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
