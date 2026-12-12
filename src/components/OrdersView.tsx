import { useEffect, useState, useMemo } from 'react';
import { 
  Order, 
  Operator, 
  RestaurantSettings, 
  ServiceStatus, 
  PaymentStatus, 
  Shift,
  RefundRecord
} from '../types';
import { api, getSession, mapBackendOrderToPosOrder } from '../lib/backend';
import { buildKot } from '../lib/escpos';
import { isPrinterReady, printBytes } from '../lib/printer';
import { formatCents, formatDateTime, formatTime } from '../storage';
import { OrderTotals } from './OrderTotals';
import { 
  Search, 
  Eye, 
  ExternalLink, 
  Printer, 
  RotateCcw, 
  XCircle, 
  ChefHat, 
  ListOrdered, 
  ChevronLeft, 
  ChevronRight,
  AlertTriangle,
  Clock,
  ArrowRight,
  Phone,
  CheckCircle2,
  RefreshCw,
} from 'lucide-react';

interface OrdersViewProps {
  orders: Order[];
  operators: Operator[];
  settings: RestaurantSettings;
  activeOperator: Operator;
  currentShift: Shift | undefined;
  onSelectOrderForRegister: (order: Order) => void;
  onUpdateOrder: (updated: Order) => void;
  onOpenReceipt: (order: Order) => void;
  onShowToast: (msg: string, type: 'success' | 'warning' | 'error') => void;
}

type OrderTab = 'open' | 'held' | 'closed';

export function OrdersView({
  orders,
  operators,
  settings,
  activeOperator,
  currentShift,
  onSelectOrderForRegister,
  onUpdateOrder,
  onOpenReceipt,
  onShowToast,
}: OrdersViewProps) {
  // Main view tabs: Open, Held, Closed
  const [activeTab, setActiveTab] = useState<OrderTab>('open');

  // Cloud Pending Online / Phone / Table QR Orders
  const cloudSession = getSession();
  const [pendingCloudOrders, setPendingCloudOrders] = useState<any[]>([]);
  const [loadingCloudOrders, setLoadingCloudOrders] = useState(false);
  const [cloudOrdersError, setCloudOrdersError] = useState('');
  const [busyCloudIds, setBusyCloudIds] = useState<Record<string, boolean>>({});

  const loadPendingCloudOrders = async () => {
    if (!cloudSession?.outlet) return;
    setLoadingCloudOrders(true);
    try {
      const rows = await api('/orders?status=PENDING_ACCEPT');
      if (Array.isArray(rows)) {
        setPendingCloudOrders(rows);
        setCloudOrdersError('');
      }
    } catch (e: any) {
      setCloudOrdersError(e?.message || 'Unable to fetch online orders from server.');
    } finally {
      setLoadingCloudOrders(false);
    }
  };

  useEffect(() => {
    if (!cloudSession?.outlet) return;
    loadPendingCloudOrders();
    const t = window.setInterval(loadPendingCloudOrders, 10_000);
    const onChanged = () => loadPendingCloudOrders();
    window.addEventListener('cafe-pending-orders-changed', onChanged);
    return () => {
      window.clearInterval(t);
      window.removeEventListener('cafe-pending-orders-changed', onChanged);
    };
  }, [cloudSession?.outlet?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleAcceptCloudOrder = async (o: any) => {
    if (busyCloudIds[o.id]) return;
    setBusyCloudIds((b) => ({ ...b, [o.id]: true }));
    try {
      const r = await api(`/orders/${o.id}/accept`, { method: 'POST' });
      const posOrder = mapBackendOrderToPosOrder(
        { ...r, source: r.source || o.source, table_label: r.table_label ?? o.table_label },
        { id: activeOperator.id, name: activeOperator.name },
        currentShift?.id ?? null
      );
      onUpdateOrder(posOrder);
      if (isPrinterReady() && r.kot) {
        printBytes(buildKot(posOrder, posOrder.lines, settings, r.kot.kot_no)).catch(() => undefined);
      }
      setPendingCloudOrders((prev) => prev.filter((x) => x.id !== o.id));
      onShowToast('Order confirmed & sent to Kitchen (KOT)', 'success');
    } catch (e: any) {
      if (e?.status === 409) {
        setPendingCloudOrders((prev) => prev.filter((x) => x.id !== o.id));
        onShowToast('Order was already confirmed', 'warning');
      } else {
        onShowToast(e?.message || 'Failed to confirm order', 'error');
      }
    } finally {
      setBusyCloudIds((b) => {
        const next = { ...b };
        delete next[o.id];
        return next;
      });
    }
  };

  const handleRejectCloudOrder = async (o: any) => {
    if (busyCloudIds[o.id]) return;
    const reason = prompt('Reason for rejecting order:') ?? '';
    setBusyCloudIds((b) => ({ ...b, [o.id]: true }));
    try {
      await api(`/orders/${o.id}/reject?reason=${encodeURIComponent(reason)}`, { method: 'POST' });
      setPendingCloudOrders((prev) => prev.filter((x) => x.id !== o.id));
      onShowToast('Order rejected', 'warning');
    } catch (e: any) {
      if (e?.status === 409) {
        setPendingCloudOrders((prev) => prev.filter((x) => x.id !== o.id));
      } else {
        onShowToast(e?.message || 'Failed to reject order', 'error');
      }
    } finally {
      setBusyCloudIds((b) => {
        const next = { ...b };
        delete next[o.id];
        return next;
      });
    }
  };

  // Compact Preparation List toggle for open orders
  const [showPrepList, setShowPrepList] = useState(false);

  // Search & Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | 'dine_in' | 'takeaway'>('all');
  const [serviceStatusFilter, setServiceStatusFilter] = useState<string>('all');
  const [paymentStatusFilter, setPaymentStatusFilter] = useState<string>('all');
  const [operatorFilter, setOperatorFilter] = useState<string>('all');

  // Pagination (25 rows per page)
  const [currentPage, setCurrentPage] = useState(1);
  const rowsPerPage = 25;

  // Selected order for Detail Drawer
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);

  // Refund Modal State
  const [isRefundModalOpen, setIsRefundModalOpen] = useState(false);
  const [refundAmountInput, setRefundAmountInput] = useState('');
  const [refundMethod, setRefundMethod] = useState<'cash' | 'card_demo'>('card_demo');
  const [refundReason, setRefundReason] = useState('');

  // Cancel Confirmation Modal State
  const [isCancelConfirmOpen, setIsCancelConfirmOpen] = useState(false);

  // Filter orders by tab
  const tabFilteredOrders = useMemo(() => {
    return orders.filter((order) => {
      if (activeTab === 'open') {
        return (
          order.serviceStatus !== 'closed' &&
          order.serviceStatus !== 'canceled' &&
          order.serviceStatus !== 'draft'
        );
      }
      if (activeTab === 'held') {
        return order.serviceStatus === 'draft';
      }
      if (activeTab === 'closed') {
        return (
          order.serviceStatus === 'closed' ||
          order.serviceStatus === 'canceled'
        );
      }
      return true;
    });
  }, [orders, activeTab]);

  // Apply search & advanced filters
  const filteredOrders = useMemo(() => {
    return tabFilteredOrders.filter((order) => {
      // Search
      const q = searchQuery.toLowerCase().trim();
      const matchesSearch =
        !q ||
        order.orderNumber.toLowerCase().includes(q) ||
        (order.tableNumber !== null && `table ${order.tableNumber}`.includes(q)) ||
        (order.customerName && order.customerName.toLowerCase().includes(q)) ||
        (order.customerPhone && order.customerPhone.toLowerCase().includes(q));

      if (!matchesSearch) return false;

      // Type
      if (typeFilter !== 'all' && order.type !== typeFilter) return false;

      // Service status
      if (serviceStatusFilter !== 'all' && order.serviceStatus !== serviceStatusFilter) return false;

      // Payment status
      if (paymentStatusFilter !== 'all' && order.paymentStatus !== paymentStatusFilter) return false;

      // Operator
      if (operatorFilter !== 'all' && order.operatorId !== operatorFilter) return false;

      return true;
    }).sort((a, b) => new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime());
  }, [
    tabFilteredOrders,
    searchQuery,
    typeFilter,
    serviceStatusFilter,
    paymentStatusFilter,
    operatorFilter,
  ]);

  // Paginated slice
  const totalPages = Math.max(1, Math.ceil(filteredOrders.length / rowsPerPage));
  const paginatedOrders = useMemo(() => {
    const start = (currentPage - 1) * rowsPerPage;
    return filteredOrders.slice(start, start + rowsPerPage);
  }, [filteredOrders, currentPage, rowsPerPage]);

  // Prep List Orders (active non-closed orders with sent items)
  const prepOrders = useMemo(() => {
    return orders
      .filter(
        (o) =>
          o.serviceStatus === 'sent' ||
          o.serviceStatus === 'preparing' ||
          o.serviceStatus === 'ready'
      )
      .sort((a, b) => new Date(a.openedAt).getTime() - new Date(b.openedAt).getTime());
  }, [orders]);

  // Advance Service State handler (for prep list)
  const handleAdvanceServiceState = (order: Order, nextState: ServiceStatus) => {
    const now = new Date().toISOString();
    const actionDesc =
      nextState === 'preparing'
        ? 'Kitchen started preparation'
        : nextState === 'ready'
        ? 'Kitchen marked order ready for service'
        : nextState === 'served'
        ? 'Order marked served to table/guest'
        : `Service state set to ${nextState}`;

    const updated: Order = {
      ...order,
      serviceStatus: nextState,
      timeline: [
        ...order.timeline,
        {
          timestamp: now,
          description: actionDesc,
          operatorName: activeOperator.name,
        },
      ],
    };

    onUpdateOrder(updated);
    if (selectedOrder && selectedOrder.id === order.id) {
      setSelectedOrder(updated);
    }
    onShowToast(`Order ${order.orderNumber}: ${nextState}`, 'success');
  };

  // Record Refund
  const handleOpenRefundModal = (order: Order) => {
    const remainingRefundableCents = order.amountPaidCents - order.refundedAmountCents;
    setRefundAmountInput((remainingRefundableCents / 100).toFixed(2));
    setRefundReason('');
    setRefundMethod('card_demo');
    setIsRefundModalOpen(true);
  };

  const handleConfirmRefund = () => {
    if (!selectedOrder) return;
    const remainingRefundableCents = selectedOrder.amountPaidCents - selectedOrder.refundedAmountCents;
    const parsedAmountCents = Math.round(parseFloat(refundAmountInput || '0') * 100);

    if (isNaN(parsedAmountCents) || parsedAmountCents <= 0) {
      onShowToast('Enter a valid positive refund amount', 'error');
      return;
    }

    if (parsedAmountCents > remainingRefundableCents) {
      onShowToast(`Refund cannot exceed paid balance of ${formatCents(remainingRefundableCents)}`, 'error');
      return;
    }

    if (!refundReason.trim()) {
      onShowToast('A specific reason is required for refunds', 'error');
      return;
    }

    const now = new Date().toISOString();
    const refundRec: RefundRecord = {
      id: `ref-${Date.now()}`,
      timestamp: now,
      shiftId: currentShift?.id || null,
      amountCents: parsedAmountCents,
      method: refundMethod,
      reason: refundReason.trim(),
      operatorId: activeOperator.id,
      operatorName: activeOperator.name,
    };

    const newRefundedTotal = selectedOrder.refundedAmountCents + parsedAmountCents;
    const nextPaymentStatus: PaymentStatus =
      newRefundedTotal >= selectedOrder.amountPaidCents
        ? 'refunded'
        : 'partially_refunded';

    const updated: Order = {
      ...selectedOrder,
      refundedAmountCents: newRefundedTotal,
      paymentStatus: nextPaymentStatus,
      refunds: [...selectedOrder.refunds, refundRec],
      timeline: [
        ...selectedOrder.timeline,
        {
          timestamp: now,
          description: `Recorded ${refundMethod === 'cash' ? 'cash' : 'simulated card'} refund of ${formatCents(parsedAmountCents)}: ${refundReason.trim()}`,
          operatorName: activeOperator.name,
        },
      ],
    };

    onUpdateOrder(updated);
    setSelectedOrder(updated);
    setIsRefundModalOpen(false);
    onShowToast(`Refund of ${formatCents(parsedAmountCents)} recorded`, 'success');
  };

  // Cancel order (allowed only if unpaid and not closed)
  const handleCancelOrder = () => {
    if (!selectedOrder) return;
    if (selectedOrder.amountPaidCents > 0) {
      onShowToast('Paid orders cannot simply be canceled. Use Record Refund.', 'error');
      return;
    }

    const now = new Date().toISOString();
    const updated: Order = {
      ...selectedOrder,
      serviceStatus: 'canceled',
      closedAt: now,
      timeline: [
        ...selectedOrder.timeline,
        {
          timestamp: now,
          description: 'Order canceled by operator',
          operatorName: activeOperator.name,
        },
      ],
    };

    onUpdateOrder(updated);
    setSelectedOrder(updated);
    setIsCancelConfirmOpen(false);
    onShowToast(`Order ${selectedOrder.orderNumber} canceled`, 'warning');
  };

  // Status Badge helper
  const renderStatusBadge = (status: ServiceStatus) => {
    switch (status) {
      case 'draft':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#FFF2D1] text-[#825400] border border-[#825400]/20">
            Draft / Held
          </span>
        );
      case 'sent':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#FDF4E7] text-[#6E1414] border border-[#6E1414]/20">
            Sent
          </span>
        );
      case 'preparing':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#FFF2D1] text-[#825400] border border-[#825400]/20">
            Preparing
          </span>
        );
      case 'ready':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#EAF5EE] text-[#256044] border border-[#256044]/20">
            Ready
          </span>
        );
      case 'served':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#EAF5EE] text-[#256044] border border-[#256044]/20">
            Served
          </span>
        );
      case 'closed':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#FAF6EE] text-[#6B584C] border border-[#E3D5BE]">
            Closed
          </span>
        );
      case 'canceled':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#FDECEC] text-[#AD3030] border border-[#AD3030]/20">
            Canceled
          </span>
        );
    }
  };

  const renderPaymentBadge = (status: PaymentStatus) => {
    switch (status) {
      case 'unpaid':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#FDECEC] text-[#AD3030] border border-[#AD3030]/20">
            Unpaid
          </span>
        );
      case 'partially_paid':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#FFF2D1] text-[#825400] border border-[#825400]/20">
            Partially paid
          </span>
        );
      case 'paid':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#EAF5EE] text-[#256044] border border-[#256044]/20">
            Paid
          </span>
        );
      case 'partially_refunded':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#FFF2D1] text-[#825400] border border-[#825400]/20">
            Partially refunded
          </span>
        );
      case 'refunded':
        return (
          <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#FDECEC] text-[#AD3030] border border-[#AD3030]/20">
            Refunded
          </span>
        );
    }
  };

  return (
    <div className="flex-1 flex flex-col p-4 lg:p-6 max-w-[1440px] w-full mx-auto overflow-y-auto">
      {/* Title & Primary Actions Row */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 pb-4 border-b border-[#E3D5BE]">
        <div>
          <h1 className="text-[24px] font-semibold text-[#2B1B12] leading-tight">
            Orders
          </h1>
          <p className="text-[13px] text-[#6B584C] mt-0.5">
            Real-time shift orders, table tickets, and historical records
          </p>
        </div>

        {/* View mode toggle: Standard Table vs Kitchen Preparation List */}
        <div className="flex items-center gap-2">
          {activeTab === 'open' && (
            <button
              onClick={() => setShowPrepList(!showPrepList)}
              className={`h-[40px] px-3.5 rounded-md border text-[13px] font-semibold flex items-center gap-2 transition-colors ${
                showPrepList
                  ? 'bg-[#FDF4E7] border-[#6E1414] text-[#6E1414]'
                  : 'bg-[#FFFFFF] border-[#E3D5BE] text-[#2B1B12] hover:bg-[#FAF6EE]'
              }`}
            >
              <ChefHat className="w-4 h-4" />
              {showPrepList ? 'Hide Prep List' : 'Prep List View'}
            </button>
          )}
        </div>
      </div>

      {/* Preparation List Panel (Optional toggle on Open orders) */}
      {showPrepList && activeTab === 'open' && (
        <div className="my-4 p-4 rounded-lg bg-[#FFFFFF] border border-[#E3D5BE] flex flex-col gap-4">
          <div className="flex items-center justify-between border-b border-[#E3D5BE] pb-3">
            <div className="flex items-center gap-2">
              <ChefHat className="w-5 h-5 text-[#6E1414]" />
              <h2 className="font-semibold text-[17px] text-[#2B1B12]">
                Active Kitchen Preparation Tickets ({prepOrders.length})
              </h2>
            </div>
            <span className="text-[12px] text-[#6B584C]">
              Sorted oldest first for timely service
            </span>
          </div>

          {prepOrders.length === 0 ? (
            <p className="text-[14px] text-[#6B584C] py-4 text-center">
              No orders currently in the kitchen queue.
            </p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {prepOrders.map((order) => {
                const unvoidedLines = order.lines.filter((l) => !l.voided);
                return (
                  <div
                    key={order.id}
                    className="p-3.5 rounded-lg border border-[#E3D5BE] bg-[#FAF6EE] flex flex-col justify-between gap-3 text-[13px]"
                  >
                    <div>
                      {/* Ticket header */}
                      <div className="flex items-center justify-between pb-2 border-b border-[#E3D5BE]">
                        <span className="font-bold text-[15px] text-[#2B1B12]">
                          {order.orderNumber}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-[#6B584C]">
                            {order.type === 'dine_in' ? `T${order.tableNumber}` : 'Takeaway'}
                          </span>
                          {renderStatusBadge(order.serviceStatus)}
                        </div>
                      </div>

                      {/* Elapsed Age */}
                      <div className="text-[11px] text-[#6B584C] flex items-center gap-1 mt-1 mb-2">
                        <Clock className="w-3 h-3" />
                        <span>Opened: {formatTime(order.openedAt)}</span>
                      </div>

                      {/* Items & Modifiers (Never truncated) */}
                      <div className="flex flex-col gap-1.5 pt-1">
                        {unvoidedLines.map((line) => (
                          <div key={line.id} className="leading-tight">
                            <span className="font-bold text-[#2B1B12]">
                              {line.quantity}x {line.nameSnapshot}
                            </span>
                            {line.selectedModifiers.map((m, idx) => (
                              <span key={idx} className="block text-[11px] text-[#6B584C] pl-3">
                                • {m.optionName}
                              </span>
                            ))}
                            {line.lineNote && (
                              <span className="block text-[11px] text-[#6E1414] italic pl-3">
                                "{line.lineNote}"
                              </span>
                            )}
                          </div>
                        ))}
                      </div>

                      {/* Kitchen Preparation Note */}
                      {order.prepNote && (
                        <div className="mt-2.5 p-2 rounded bg-[#FFF2D1] border border-[#825400]/20 text-[12px] text-[#825400] font-medium">
                          Note: {order.prepNote}
                        </div>
                      )}
                    </div>

                    {/* Quick State Transition Actions */}
                    <div className="pt-2 border-t border-[#E3D5BE] flex items-center justify-between gap-2">
                      <button
                        onClick={() => setSelectedOrder(order)}
                        className="text-[12px] font-semibold text-[#6B584C] hover:underline"
                      >
                        Details
                      </button>

                      {order.serviceStatus === 'sent' && (
                        <button
                          onClick={() => handleAdvanceServiceState(order, 'preparing')}
                          className="h-[34px] px-3 rounded bg-[#2B1B12] text-white text-[12px] font-semibold hover:bg-black transition-colors"
                        >
                          Start preparing
                        </button>
                      )}

                      {order.serviceStatus === 'preparing' && (
                        <button
                          onClick={() => handleAdvanceServiceState(order, 'ready')}
                          className="h-[34px] px-3 rounded bg-[#6E1414] text-white text-[12px] font-semibold hover:bg-[#550E0E] transition-colors"
                        >
                          Mark ready
                        </button>
                      )}

                      {order.serviceStatus === 'ready' && (
                        <button
                          onClick={() => handleAdvanceServiceState(order, 'served')}
                          className="h-[34px] px-3 rounded bg-[#256044] text-white text-[12px] font-semibold hover:bg-[#1f5039] transition-colors"
                        >
                          Mark served
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Pending Online / Phone / Table QR Orders (Always visible for Cashier & Owner) */}
      {!cloudSession?.outlet ? (
        <div className="mt-4 bg-[#FFF2D1] border border-[#825400]/40 rounded-xl px-4 py-3 text-[13px] text-[#2B1B12] flex items-center justify-between gap-3 flex-wrap">
          <span>
            <b>Not signed in to Cloud POS.</b> Sign in as cafe staff (e.g. <code>cw_cashier</code> / PIN <code>2222</code> for <code>cafe-wheat</code>) to receive live mobile app &amp; QR orders.
          </span>
          <a
            href="#/login"
            className="h-8 px-3 rounded-lg bg-[#6E1414] text-white text-[12px] font-bold inline-flex items-center"
          >
            Staff Sign In
          </a>
        </div>
      ) : (
        <div className="mt-4 bg-white rounded-xl border border-[#E3D5BE] overflow-hidden">
          <div className="px-4 py-2.5 bg-[#FDF4E7] border-b border-[#E3D5BE] flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 text-[13px] font-bold text-[#6E1414]">
              <Phone className="w-4 h-4" />
              <span>
                Incoming Phone &amp; Table QR Orders ({pendingCloudOrders.length})
              </span>
              <span className="text-[11px] font-normal text-[#6B584C]">
                · Outlet: <code>{cloudSession.outlet.slug}</code>
              </span>
            </div>
            <button
              type="button"
              onClick={loadPendingCloudOrders}
              disabled={loadingCloudOrders}
              className="h-8 px-2.5 rounded-lg border border-[#E3D5BE] bg-white text-[12px] font-semibold text-[#2B1B12] inline-flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingCloudOrders ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
          {cloudOrdersError && (
            <div className="px-4 py-2.5 bg-[#FDECEC] text-[#AD3030] text-[12px] font-medium border-b border-[#E3D5BE]">
              {cloudOrdersError}
            </div>
          )}
          {pendingCloudOrders.length === 0 ? (
            <div className="px-4 py-3 text-[12px] text-[#6B584C]">
              No pending phone/QR orders for <b>{cloudSession.outlet.name}</b> (<code>{cloudSession.outlet.slug}</code>) right now.
            </div>
          ) : (
            <div className="divide-y divide-[#E3D5BE]">
              {pendingCloudOrders.map((o) => (
                <div key={o.id} className="p-3.5 flex items-center justify-between gap-3 flex-wrap text-[13px]">
                  <div className="space-y-0.5 min-w-[200px] flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <b className="text-[#2B1B12]">{o.customer_name || 'Online Customer'}</b>
                      <span className="font-bold text-[#6E1414] tabular-nums">₹{Number(o.total || 0).toFixed(0)}</span>
                      {o.table_label ? (
                        <span className="px-2 py-0.5 rounded-full bg-[#6E1414] text-white text-[11px] font-bold">
                          Table {o.table_label} QR
                        </span>
                      ) : o.payment_method === 'UPI' ? (
                        <span className="px-2 py-0.5 rounded-full bg-[#256044] text-white text-[11px] font-bold">
                          UPI Direct{o.upi_ref ? ` (${o.upi_ref})` : ''}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full bg-[#FFF2D1] text-[#825400] border border-[#825400]/30 text-[11px] font-bold">
                          COD · Call to Confirm
                        </span>
                      )}
                    </div>
                    <div className="text-[12px] text-[#6B584C]">
                      {(o.items || []).map((i: any) => `${i.qty}× ${i.name}`).join(', ')}
                    </div>
                    {(o.customer_phone || o.delivery_address) && (
                      <div className="flex items-center gap-2 flex-wrap pt-0.5">
                        {o.customer_phone && (
                          <a
                            href={`tel:${o.customer_phone}`}
                            className="inline-flex items-center gap-1 text-[12px] font-bold text-[#6E1414] hover:underline"
                          >
                            <Phone className="w-3 h-3" />
                            Call {o.customer_phone}
                          </a>
                        )}
                        {o.delivery_address && (
                          <span className="text-[12px] text-[#6B584C]">· {o.delivery_address}</span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={Boolean(busyCloudIds[o.id])}
                      onClick={() => handleAcceptCloudOrder(o)}
                      className="h-9 px-3.5 rounded-lg bg-[#256044] hover:bg-[#1C4B35] disabled:opacity-50 text-white text-[12px] font-bold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {busyCloudIds[o.id] ? 'Confirming…' : 'Confirm & KOT'}
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(busyCloudIds[o.id])}
                      onClick={() => handleRejectCloudOrder(o)}
                      className="h-9 px-3 rounded-lg border border-[#E3D5BE] text-[#AD3030] hover:bg-[#FDECEC] disabled:opacity-50 text-[12px] font-semibold cursor-pointer"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tabs: Open / Held / Closed */}
      <div className="flex items-center gap-2 my-4 border-b border-[#E3D5BE]">
        <button
          onClick={() => {
            setActiveTab('open');
            setCurrentPage(1);
          }}
          className={`h-[40px] px-4 font-semibold text-[14px] border-b-2 transition-colors -mb-[1px] ${
            activeTab === 'open'
              ? 'border-[#6E1414] text-[#6E1414]'
              : 'border-transparent text-[#6B584C] hover:text-[#2B1B12]'
          }`}
        >
          Open Orders (
          {orders.filter(
            (o) =>
              o.serviceStatus !== 'closed' &&
              o.serviceStatus !== 'canceled' &&
              o.serviceStatus !== 'draft'
          ).length}
          )
        </button>

        <button
          onClick={() => {
            setActiveTab('held');
            setCurrentPage(1);
          }}
          className={`h-[40px] px-4 font-semibold text-[14px] border-b-2 transition-colors -mb-[1px] ${
            activeTab === 'held'
              ? 'border-[#6E1414] text-[#6E1414]'
              : 'border-transparent text-[#6B584C] hover:text-[#2B1B12]'
          }`}
        >
          Held Drafts ({orders.filter((o) => o.serviceStatus === 'draft').length})
        </button>

        <button
          onClick={() => {
            setActiveTab('closed');
            setCurrentPage(1);
          }}
          className={`h-[40px] px-4 font-semibold text-[14px] border-b-2 transition-colors -mb-[1px] ${
            activeTab === 'closed'
              ? 'border-[#6E1414] text-[#6E1414]'
              : 'border-transparent text-[#6B584C] hover:text-[#2B1B12]'
          }`}
        >
          Closed / History (
          {orders.filter((o) => o.serviceStatus === 'closed' || o.serviceStatus === 'canceled').length}
          )
        </button>
      </div>

      {/* Filter Toolbar */}
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-5 gap-2.5 mb-4">
        {/* Search */}
        <div className="relative md:col-span-2">
          <Search className="w-4 h-4 text-[#6B584C] absolute left-3 top-3.5" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setCurrentPage(1);
            }}
            placeholder="Search order #, table, customer..."
            className="h-[44px] pl-9 pr-3 w-full rounded-md border border-[#E3D5BE] bg-[#FFFFFF] text-[13px] focus:outline-none focus:ring-2 focus:ring-[#6E1414]"
          />
        </div>

        {/* Type Filter */}
        <select
          value={typeFilter}
          onChange={(e) => {
            setTypeFilter(e.target.value as any);
            setCurrentPage(1);
          }}
          className="h-[44px] px-3 rounded-md border border-[#E3D5BE] bg-[#FFFFFF] text-[13px] text-[#2B1B12]"
        >
          <option value="all">All Service Types</option>
          <option value="dine_in">Dine-in Only</option>
          <option value="takeaway">Takeaway Only</option>
        </select>

        {/* Service Status Filter */}
        <select
          value={serviceStatusFilter}
          onChange={(e) => {
            setServiceStatusFilter(e.target.value);
            setCurrentPage(1);
          }}
          className="h-[44px] px-3 rounded-md border border-[#E3D5BE] bg-[#FFFFFF] text-[13px] text-[#2B1B12]"
        >
          <option value="all">All Service States</option>
          <option value="draft">Draft / Held</option>
          <option value="sent">Sent</option>
          <option value="preparing">Preparing</option>
          <option value="ready">Ready</option>
          <option value="served">Served</option>
          <option value="closed">Closed</option>
          <option value="canceled">Canceled</option>
        </select>

        {/* Payment Status Filter */}
        <select
          value={paymentStatusFilter}
          onChange={(e) => {
            setPaymentStatusFilter(e.target.value);
            setCurrentPage(1);
          }}
          className="h-[44px] px-3 rounded-md border border-[#E3D5BE] bg-[#FFFFFF] text-[13px] text-[#2B1B12]"
        >
          <option value="all">All Payment States</option>
          <option value="unpaid">Unpaid</option>
          <option value="partially_paid">Partially paid</option>
          <option value="paid">Paid</option>
          <option value="partially_refunded">Partially refunded</option>
          <option value="refunded">Refunded</option>
        </select>
      </div>

      {/* Orders Data Table */}
      <div className="bg-[#FFFFFF] rounded-lg border border-[#E3D5BE] overflow-hidden flex flex-col">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[14px] border-collapse">
            <thead>
              <tr className="border-b border-[#E3D5BE] bg-[#FAF6EE] text-[12px] font-semibold text-[#6B584C] uppercase tracking-wider">
                <th className="p-3.5">Order #</th>
                <th className="p-3.5">Opened</th>
                <th className="p-3.5">Type / Table</th>
                <th className="p-3.5">Guest / Customer</th>
                <th className="p-3.5 text-center">Items</th>
                <th className="p-3.5">Service State</th>
                <th className="p-3.5">Payment State</th>
                <th className="p-3.5 text-right">Total Due</th>
                <th className="p-3.5">Operator</th>
                <th className="p-3.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E3D5BE]">
              {paginatedOrders.length === 0 ? (
                <tr>
                  <td colSpan={10} className="p-8 text-center text-[#6B584C]">
                    No orders matching the active criteria.
                  </td>
                </tr>
              ) : (
                paginatedOrders.map((order) => {
                  const itemCount = order.lines
                    .filter((l) => !l.voided)
                    .reduce((sum, l) => sum + l.quantity, 0);

                  return (
                    <tr
                      key={order.id}
                      className="hover:bg-[#FAF6EE]/80 transition-colors h-[56px]"
                    >
                      <td className="p-3.5 font-bold tabular-nums text-[#2B1B12]">
                        {order.orderNumber}
                      </td>
                      <td className="p-3.5 text-[13px] text-[#6B584C] tabular-nums">
                        {formatDateTime(order.openedAt)}
                      </td>
                      <td className="p-3.5 font-medium text-[#2B1B12]">
                        {order.type === 'dine_in'
                          ? `Table ${order.tableNumber ?? 'N/A'}`
                          : 'Takeaway'}
                      </td>
                      <td className="p-3.5 text-[13px]">
                        {order.customerName ? (
                          <div className="flex flex-col">
                            <span className="font-medium text-[#2B1B12]">
                              {order.customerName}
                            </span>
                            {order.customerPhone && (
                              <a
                                href={`tel:${order.customerPhone}`}
                                onClick={(e) => e.stopPropagation()}
                                className="text-[11px] font-bold text-[#6E1414] hover:underline"
                              >
                                Call {order.customerPhone}
                              </a>
                            )}
                          </div>
                        ) : (
                          <span className="text-[#6B584C]">
                            {order.guestCount} {order.guestCount === 1 ? 'guest' : 'guests'}
                          </span>
                        )}
                      </td>
                      <td className="p-3.5 text-center tabular-nums font-semibold">
                        {itemCount}
                      </td>
                      <td className="p-3.5">{renderStatusBadge(order.serviceStatus)}</td>
                      <td className="p-3.5">{renderPaymentBadge(order.paymentStatus)}</td>
                      <td className="p-3.5 text-right font-bold tabular-nums text-[#2B1B12]">
                        {formatCents(order.totalDueCents)}
                      </td>
                      <td className="p-3.5 text-[13px] text-[#6B584C]">
                        {order.operatorName}
                      </td>
                      <td className="p-3.5 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          {/* Open in Register (for active orders) */}
                          {order.serviceStatus !== 'closed' &&
                            order.serviceStatus !== 'canceled' && (
                              <button
                                onClick={() => onSelectOrderForRegister(order)}
                                className="h-[32px] px-2.5 rounded border border-[#E3D5BE] bg-[#FFFFFF] text-[12px] font-semibold text-[#6E1414] hover:bg-[#FDF4E7] transition-colors"
                                title="Open order in Register without making a copy"
                              >
                                Open order
                              </button>
                            )}

                          {/* Detail View */}
                          <button
                            onClick={() => setSelectedOrder(order)}
                            className="h-[32px] px-2.5 rounded border border-[#E3D5BE] bg-[#FFFFFF] text-[12px] font-medium text-[#2B1B12] hover:bg-[#FAF6EE]"
                            title="View detailed receipt & audit history"
                          >
                            Details
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Controls */}
        <div className="p-3 border-t border-[#E3D5BE] bg-[#FAF6EE] flex items-center justify-between text-[13px] text-[#6B584C]">
          <span>
            Showing {(currentPage - 1) * rowsPerPage + 1} to{' '}
            {Math.min(currentPage * rowsPerPage, filteredOrders.length)} of{' '}
            {filteredOrders.length} orders
          </span>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              disabled={currentPage === 1}
              className="p-1.5 rounded border border-[#E3D5BE] bg-white disabled:opacity-40 hover:bg-[#FAF6EE]"
              aria-label="Previous page"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="font-semibold tabular-nums text-[#2B1B12]">
              Page {currentPage} of {totalPages}
            </span>
            <button
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
              className="p-1.5 rounded border border-[#E3D5BE] bg-white disabled:opacity-40 hover:bg-[#FAF6EE]"
              aria-label="Next page"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Order Detail Modal / Side Panel */}
      {selectedOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 overflow-y-auto">
          <div 
            className="bg-[#FFFFFF] rounded-lg border border-[#E3D5BE] w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden"
            style={{ boxShadow: '0 8px 24px rgba(35,30,20,0.14)' }}
          >
            {/* Header */}
            <div className="px-6 py-4 border-b border-[#E3D5BE] flex items-center justify-between bg-[#FAF6EE]">
              <div className="flex items-center gap-3">
                <span className="text-[20px] font-bold text-[#2B1B12] tabular-nums">
                  Order {selectedOrder.orderNumber}
                </span>
                {renderStatusBadge(selectedOrder.serviceStatus)}
                {renderPaymentBadge(selectedOrder.paymentStatus)}
              </div>
              <button
                onClick={() => setSelectedOrder(null)}
                className="text-[#6B584C] hover:text-[#2B1B12] text-[18px] p-1"
              >
                ✕
              </button>
            </div>

            {/* Split Content: Receipt-Style Items Area (Left) + 320px Side Panel (Right) */}
            <div className="flex-1 flex flex-col md:flex-row overflow-hidden">
              {/* Left: Wide receipt-style item area */}
              <div className="flex-1 p-6 overflow-y-auto flex flex-col gap-5 border-b md:border-b-0 md:border-r border-[#E3D5BE]">
                {/* Meta details */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 rounded-lg bg-[#FAF6EE] border border-[#E3D5BE] text-[13px]">
                  <div>
                    <span className="text-[11px] text-[#6B584C] block uppercase">Type</span>
                    <span className="font-semibold text-[#2B1B12]">
                      {selectedOrder.type === 'dine_in'
                        ? `Table ${selectedOrder.tableNumber ?? 'N/A'}`
                        : 'Takeaway'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[11px] text-[#6B584C] block uppercase">Guests</span>
                    <span className="font-semibold text-[#2B1B12]">
                      {selectedOrder.guestCount}
                    </span>
                  </div>
                  <div>
                    <span className="text-[11px] text-[#6B584C] block uppercase">Opened</span>
                    <span className="font-semibold text-[#2B1B12] tabular-nums">
                      {formatTime(selectedOrder.openedAt)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[11px] text-[#6B584C] block uppercase">Operator</span>
                    <span className="font-semibold text-[#2B1B12]">
                      {selectedOrder.operatorName}
                    </span>
                  </div>
                </div>

                {/* Items list */}
                <div className="flex flex-col gap-2">
                  <h3 className="font-semibold text-[15px] text-[#2B1B12]">Order Items</h3>
                  <div className="border border-[#E3D5BE] rounded-lg divide-y divide-[#E3D5BE]">
                    {selectedOrder.lines.map((line) => (
                      <div
                        key={line.id}
                        className={`p-3 text-[13px] flex items-start justify-between gap-3 ${
                          line.voided ? 'bg-[#FDECEC]/30 opacity-60 line-through' : 'bg-white'
                        }`}
                      >
                        <div>
                          <span className="font-semibold text-[#2B1B12]">
                            {line.quantity}x {line.nameSnapshot}
                          </span>
                          {line.selectedModifiers.map((mod, i) => (
                            <span key={i} className="block text-[12px] text-[#6B584C] pl-3">
                              + {mod.optionName}{' '}
                              {mod.priceDeltaCents > 0 &&
                                `(${formatCents(mod.priceDeltaCents * line.quantity)})`}
                            </span>
                          ))}
                          {line.lineNote && (
                            <span className="block text-[11px] text-[#6E1414] italic pl-3">
                              "{line.lineNote}"
                            </span>
                          )}
                          {line.lineDiscountCents > 0 && (
                            <span className="block text-[11px] text-[#AD3030] font-medium pl-3">
                              {line.lineDiscountLabel || 'Discount'} (−{formatCents(line.lineDiscountCents)})
                            </span>
                          )}
                          {line.voided && (
                            <span className="block text-[11px] text-[#AD3030] font-bold pl-3">
                              Voided: {line.voidReason}
                            </span>
                          )}
                        </div>
                        <span className="font-bold tabular-nums text-[#2B1B12]">
                          {formatCents(line.lineTotalCents)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Preparation Note & Internal Note */}
                {(selectedOrder.prepNote || selectedOrder.internalNote) && (
                  <div className="flex flex-col gap-2">
                    {selectedOrder.prepNote && (
                      <div className="p-3 rounded-lg bg-[#FFF2D1] border border-[#825400]/20 text-[13px] text-[#825400]">
                        <span className="font-bold block">Preparation note:</span>
                        <span>{selectedOrder.prepNote}</span>
                      </div>
                    )}
                    {selectedOrder.internalNote && (
                      <div className="p-3 rounded-lg bg-[#FAF6EE] border border-[#E3D5BE] text-[13px] text-[#6B584C]">
                        <span className="font-bold block">Internal note:</span>
                        <span>{selectedOrder.internalNote}</span>
                      </div>
                    )}
                  </div>
                )}

                {/* Totals Breakdown */}
                <div className="p-4 rounded-lg bg-[#FAF6EE] border border-[#E3D5BE] flex flex-col gap-1.5 text-[13px]">
                  <OrderTotals order={selectedOrder} settings={settings} showPaymentRows />

                  {selectedOrder.refundedAmountCents > 0 && (
                    <div className="flex justify-between text-[13px] text-[#AD3030] font-semibold">
                      <span>Total Refunded:</span>
                      <span className="tabular-nums">
                        -{formatCents(selectedOrder.refundedAmountCents)}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Right: 320px Side Panel (Audit Log, Payments & Actions) */}
              <div className="w-full md:w-[320px] p-5 overflow-y-auto bg-[#FAF6EE] flex flex-col justify-between gap-5 shrink-0">
                <div className="flex flex-col gap-4">
                  {/* Action Buttons */}
                  <div className="flex flex-col gap-2">
                    {/* Resume in Register */}
                    {selectedOrder.serviceStatus !== 'closed' &&
                      selectedOrder.serviceStatus !== 'canceled' && (
                        <button
                          onClick={() => {
                            onSelectOrderForRegister(selectedOrder);
                            setSelectedOrder(null);
                          }}
                          className="h-[44px] rounded-md bg-[#6E1414] text-white text-[14px] font-semibold hover:bg-[#550E0E] transition-colors flex items-center justify-center gap-2"
                        >
                          <ExternalLink className="w-4 h-4" />
                          Resume in Register
                        </button>
                      )}

                    {/* Print Receipt */}
                    <button
                      onClick={() => onOpenReceipt(selectedOrder)}
                      className="h-[40px] rounded-md border border-[#E3D5BE] bg-white text-[13px] font-medium text-[#2B1B12] hover:bg-[#ecebe6] transition-colors flex items-center justify-center gap-2"
                    >
                      <Printer className="w-4 h-4" />
                      Print receipt
                    </button>

                    {/* Record Refund */}
                    {selectedOrder.amountPaidCents > selectedOrder.refundedAmountCents && (
                      <button
                        onClick={() => handleOpenRefundModal(selectedOrder)}
                        className="h-[40px] rounded-md border border-[#AD3030]/30 text-[#AD3030] bg-[#FFFFFF] text-[13px] font-medium hover:bg-[#FDECEC] transition-colors flex items-center justify-center gap-2"
                      >
                        <RotateCcw className="w-4 h-4" />
                        Record refund
                      </button>
                    )}

                    {/* Cancel Order (eligible only if unpaid & not closed) */}
                    {selectedOrder.amountPaidCents === 0 &&
                      selectedOrder.serviceStatus !== 'closed' &&
                      selectedOrder.serviceStatus !== 'canceled' && (
                        <button
                          onClick={() => setIsCancelConfirmOpen(true)}
                          className="h-[40px] rounded-md border border-[#AD3030] bg-[#FFFFFF] text-[#AD3030] text-[13px] font-medium hover:bg-[#FDECEC] transition-colors flex items-center justify-center gap-2"
                        >
                          <XCircle className="w-4 h-4" />
                          Cancel order
                        </button>
                      )}
                  </div>

                  {/* Payments Recorded */}
                  {selectedOrder.payments.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <span className="text-[12px] font-bold text-[#6B584C] uppercase tracking-wider">
                        Payments
                      </span>
                      {selectedOrder.payments.map((p) => (
                        <div
                          key={p.id}
                          className="p-2.5 rounded border border-[#E3D5BE] bg-white text-[12px] flex flex-col gap-0.5"
                        >
                          <div className="flex justify-between font-semibold">
                            <span>{p.method === 'cash' ? 'Cash' : 'Card demo'}</span>
                            <span className="tabular-nums">{formatCents(p.amountCents)}</span>
                          </div>
                          <span className="text-[11px] text-[#6B584C]">
                            {formatTime(p.timestamp)} • by {p.operatorName}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Refunds Recorded */}
                  {selectedOrder.refunds.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <span className="text-[12px] font-bold text-[#AD3030] uppercase tracking-wider">
                        Refunds
                      </span>
                      {selectedOrder.refunds.map((r) => (
                        <div
                          key={r.id}
                          className="p-2.5 rounded border border-[#AD3030]/20 bg-[#FDECEC] text-[12px] flex flex-col gap-0.5"
                        >
                          <div className="flex justify-between font-semibold text-[#AD3030]">
                            <span>{r.method === 'cash' ? 'Cash' : 'Card demo'}</span>
                            <span className="tabular-nums">-{formatCents(r.amountCents)}</span>
                          </div>
                          <p className="text-[11px] text-[#6B584C] italic">"{r.reason}"</p>
                          <span className="text-[11px] text-[#6B584C]">
                            {formatTime(r.timestamp)} • by {r.operatorName}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Audit Event Timeline */}
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[12px] font-bold text-[#6B584C] uppercase tracking-wider">
                      Audit Timeline
                    </span>
                    <div className="flex flex-col gap-2 border-l-2 border-[#E3D5BE] pl-3">
                      {selectedOrder.timeline.map((event, idx) => (
                        <div key={idx} className="text-[12px] leading-tight">
                          <span className="text-[#6B584C] text-[11px] block tabular-nums">
                            {formatTime(event.timestamp)} • {event.operatorName}
                          </span>
                          <span className="text-[#2B1B12] font-medium">
                            {event.description}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Record Refund Modal */}
      {isRefundModalOpen && selectedOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
          <div 
            className="bg-[#FFFFFF] rounded-lg border border-[#E3D5BE] w-full max-w-md p-6 flex flex-col gap-4"
            style={{ boxShadow: '0 8px 24px rgba(35,30,20,0.14)' }}
          >
            <div className="flex items-center justify-between pb-3 border-b border-[#E3D5BE]">
              <h3 className="font-semibold text-[17px] text-[#2B1B12]">
                Record Refund for {selectedOrder.orderNumber}
              </h3>
              <button
                onClick={() => setIsRefundModalOpen(false)}
                className="text-[#6B584C] hover:text-[#2B1B12]"
              >
                ✕
              </button>
            </div>

            <div className="p-3 rounded-md bg-[#FAF6EE] border border-[#E3D5BE] text-[13px] flex justify-between">
              <span className="text-[#6B584C]">Max Refundable Amount:</span>
              <span className="font-bold tabular-nums text-[#2B1B12]">
                {formatCents(selectedOrder.amountPaidCents - selectedOrder.refundedAmountCents)}
              </span>
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[13px] font-medium text-[#2B1B12]">
                Refund Amount ($)
              </label>
              <input
                type="number"
                step="0.01"
                value={refundAmountInput}
                onChange={(e) => setRefundAmountInput(e.target.value)}
                className="h-[44px] px-3 rounded-md border border-[#E3D5BE] text-[15px] font-bold tabular-nums"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[13px] font-medium text-[#2B1B12]">
                Refund Method
              </label>
              <select
                value={refundMethod}
                onChange={(e) => setRefundMethod(e.target.value as any)}
                className="h-[44px] px-3 rounded-md border border-[#E3D5BE] text-[13px]"
              >
                <option value="card_demo">Simulated Card Refund</option>
                <option value="cash">Cash Refund</option>
              </select>
              <span className="text-[11px] text-[#6B584C]">
                Card refunds are simulated locally without connecting to payment hardware.
              </span>
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[13px] font-medium text-[#2B1B12]">
                Required Reason for Refund
              </label>
              <input
                type="text"
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder="e.g. Guest satisfaction, returned dish, billing correction"
                className="h-[44px] px-3 rounded-md border border-[#E3D5BE] text-[13px]"
              />
            </div>

            <div className="pt-3 border-t border-[#E3D5BE] flex justify-end gap-2">
              <button
                onClick={() => setIsRefundModalOpen(false)}
                className="h-[40px] px-4 rounded-md border border-[#E3D5BE] text-[14px]"
              >
                Cancel
              </button>
              <button
                onClick={handleConfirmRefund}
                className="h-[40px] px-5 rounded-md bg-[#AD3030] text-white text-[14px] font-semibold hover:bg-[#8f2525]"
              >
                Confirm refund
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Cancel Order Confirmation Modal */}
      {isCancelConfirmOpen && selectedOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
          <div 
            className="bg-[#FFFFFF] rounded-lg border border-[#E3D5BE] w-full max-w-md p-6 flex flex-col gap-4"
            style={{ boxShadow: '0 8px 24px rgba(35,30,20,0.14)' }}
          >
            <div className="flex items-center gap-2 text-[#AD3030]">
              <AlertTriangle className="w-5 h-5" />
              <h3 className="font-semibold text-[17px] text-[#2B1B12]">
                Cancel Order {selectedOrder.orderNumber}?
              </h3>
            </div>
            <p className="text-[14px] text-[#6B584C]">
              Are you sure you want to cancel this unpaid order? This will mark the order as canceled in audit records.
            </p>
            <div className="pt-3 border-t border-[#E3D5BE] flex justify-end gap-2">
              <button
                onClick={() => setIsCancelConfirmOpen(false)}
                className="h-[40px] px-4 rounded-md border border-[#E3D5BE] text-[14px]"
              >
                Go back
              </button>
              <button
                onClick={handleCancelOrder}
                className="h-[40px] px-5 rounded-md bg-[#AD3030] text-white text-[14px] font-semibold hover:bg-[#8f2525]"
              >
                Cancel order
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
