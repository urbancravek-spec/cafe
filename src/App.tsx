import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { App as CapApp } from '@capacitor/app';
import {
  ActiveNav,
  Customer,
  MenuItem,
  Order,
  OrderLine,
  Route,
  StockChange,
} from './types';
import { registerQuotaErrorHandler, useStorage } from './storage';
import { buildTickets } from './lib/kds';
import { activeScheduledRules } from './lib/discounts';
import { canSend, stockStatus } from './lib/stock';
import { useNow } from './hooks/useNow';
import { Toast, ToastMessage } from './components/Toast';
import { CafeLoader3D } from './components/CafeLoader3D';

const Navigation = lazy(() => import('./components/Navigation').then((m) => ({ default: m.Navigation })));
const RegisterView = lazy(() => import('./components/RegisterView').then((m) => ({ default: m.RegisterView })));
const OrdersView = lazy(() => import('./components/OrdersView').then((m) => ({ default: m.OrdersView })));
const KitchenView = lazy(() => import('./components/kitchen/KitchenView').then((m) => ({ default: m.KitchenView })));
const TablesView = lazy(() => import('./components/TablesView').then((m) => ({ default: m.TablesView })));
const ReservationsView = lazy(() => import('./components/reservations/ReservationsView').then((m) => ({ default: m.ReservationsView })));
const MenuView = lazy(() => import('./components/MenuView').then((m) => ({ default: m.MenuView })));
const InventoryView = lazy(() => import('./components/inventory/InventoryView').then((m) => ({ default: m.InventoryView })));
const DiscountsView = lazy(() => import('./components/discounts/DiscountsView').then((m) => ({ default: m.DiscountsView })));
const CustomersView = lazy(() => import('./components/CustomersView').then((m) => ({ default: m.CustomersView })));
const ShiftsView = lazy(() => import('./components/ShiftsView').then((m) => ({ default: m.ShiftsView })));
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const ReceiptModal = lazy(() => import('./components/ReceiptModal').then((m) => ({ default: m.ReceiptModal })));
const BackendLoginModal = lazy(() => import('./components/BackendLoginModal').then((m) => ({ default: m.BackendLoginModal })));
const IncomingOrdersBanner = lazy(() => import('./components/IncomingOrdersBanner').then((m) => ({ default: m.IncomingOrdersBanner })));
const ExpensesView = lazy(() => import('./components/ExpensesView').then((m) => ({ default: m.ExpensesView })));
const OwnerDashboardView = lazy(() => import('./components/OwnerDashboardView').then((m) => ({ default: m.OwnerDashboardView })));
const SuperAdminView = lazy(() => import('./components/SuperAdminView').then((m) => ({ default: m.SuperAdminView })));
const SuperAdminLoginView = lazy(() => import('./components/SuperAdminLoginView').then((m) => ({ default: m.SuperAdminLoginView })));
const AuthFlow = lazy(() => import('./components/auth/AuthFlow').then((m) => ({ default: m.AuthFlow })));
const UnifiedLoginPage = lazy(() => import('./components/auth/UnifiedLoginPage').then((m) => ({ default: m.UnifiedLoginPage })));
const StorefrontMenuPage = lazy(() => import('./components/landing/StorefrontMenuPage').then((m) => ({ default: m.StorefrontMenuPage })));
const PartnerApplyPage = lazy(() => import('./components/landing/PartnerApplyPage').then((m) => ({ default: m.PartnerApplyPage })));
const LegalPage = lazy(() => import('./components/landing/LegalPage').then((m) => ({ default: m.LegalPage })));
import { authApi } from './components/auth/authApi';
import {
  AUTH_EVENT,
  BackendSession,
  fetchBackendMenu,
  fetchBackendTables,
  getSession,
  markOrderDirty,
  setSession,
  startAutoSync,
  syncDirtyOrders,
} from './lib/backend';
import {
  ALLOWED_NAVS_BY_ROLE,
  DEFAULT_NAV_BY_ROLE,
  getEffectiveRole,
  isNavAllowed,
} from './lib/roles';
import { buildBill, buildKot } from './lib/escpos';
import { isPrinterReady, printBytes } from './lib/printer';
import { initNativePushNotifications } from './lib/pushNotifications';

const Landing = lazy(() =>
  import('./components/landing/Landing').then((m) => ({ default: m.Landing }))
);
const ReportsView = lazy(() =>
  import('./components/reports/ReportsView').then((m) => ({
    default: m.ReportsView,
  }))
);

const NAV_TITLES: Record<ActiveNav, string> = {
  register: 'Register',
  orders: 'Orders',
  kitchen: 'Kitchen display',
  tables: 'Tables',
  reservations: 'Reservations',
  menu: 'Menu',
  inventory: 'Inventory',
  discounts: 'Discounts',
  customers: 'Customers',
  reports: 'Reports',
  shifts: 'Shifts',
  expenses: 'Expenses',
  dashboard: 'Owner Dashboard',
  admin: 'Super Admin',
  settings: 'Settings',
};

const VALID_NAVS = new Set<ActiveNav>(Object.keys(NAV_TITLES) as ActiveNav[]);

function parseHashRoute(): Route {
  const raw = window.location.hash || '';
  if (raw === '' || raw === '#' || raw === '#/') {
    return { kind: 'landing' };
  }
  const clean = raw.replace(/^#\/?/, '');
  const [pathPart, queryPart] = clean.split('?');
  const params = new URLSearchParams(queryPart || '');
  if (pathPart === 'privacy' || pathPart === 'terms' || pathPart === 'cookies') {
    return { kind: 'legal', page: pathPart };
  }
  if (pathPart === 'partner') {
    return { kind: 'partner' };
  }
  if (pathPart === 'login') {
    return {
      kind: 'unified_login',
      mode: params.get('mode') === 'signup' ? 'signup' : 'login',
      redirect: params.get('redirect'),
      addSlug: params.get('add'),
      cafeSlug: params.get('cafe'),
    };
  }
  if (pathPart.startsWith('c/')) {
    const slug = pathPart.slice(2).split('/')[0]?.trim().toLowerCase() || 'urban-crave';
    return {
      kind: 'storefront_menu',
      cafeSlug: slug,
      tableLabel: params.get('table'),
      addSlug: params.get('add'),
      openCart: params.get('cart') === 'open',
    };
  }
  if (pathPart === 'pos-menu') {
    return { kind: 'app', nav: 'menu' };
  }
  if (pathPart === 'menu') {
    return {
      kind: 'storefront_menu',
      cafeSlug: params.get('cafe') || 'urban-crave',
      tableLabel: params.get('table'),
      addSlug: params.get('add'),
      openCart: params.get('cart') === 'open',
    };
  }
  if (pathPart === 'super-admin') {
    return { kind: 'super_admin_login' };
  }
  if (pathPart === 'auth' || pathPart.startsWith('auth/')) {
    const sub = pathPart.split('/')[1] as 'login' | 'signup' | 'forgot' | 'mobile' | undefined;
    return { kind: 'auth', screen: sub ?? 'login' };
  }
  const seg = pathPart.split('/')[0] as ActiveNav;
  if (VALID_NAVS.has(seg)) {
    return {
      kind: 'app',
      nav: seg,
      zReportToday: seg === 'reports' && params.get('z') === 'today',
    };
  }
  return { kind: 'landing' };
}

export function App() {
  const {
    settings,
    operators,
    activeOperator,
    menuItems,
    categories,
    modifierGroups,
    tables,
    customers,
    orders,
    orderHistory,
    shifts,
    reservations,
    waitlist,
    discountRules,
    stockLog,
    currentShift,
    currentRegisterOrderId,
    storageBytesUsed,
    saveSettings,
    saveOperators,
    setActiveOperatorId,
    setCurrentRegisterOrderId,
    saveMenuItem,
    saveCategory,
    saveCategoriesBatch,
    saveModifierGroup,
    saveTable,
    saveTablesBatch,
    saveOrder,
    createDraftOrder,
    openShift,
    closeShift,
    addCashMovement,
    saveCustomer,
    saveReservation,
    saveWaitlistEntry,
    saveDiscountRule,
    deleteDiscountRule,
    applyStockChanges,
    bumpLines,
    unbumpLines,
    exportCSV,
    resetAllData,
    hydrateFromCloud,
  } = useStorage();

  const [route, setRoute] = useState<Route>(() => parseHashRoute());
  const now = useNow(30000);

  const [currentOrder, setCurrentOrder] = useState<Order>(() => {
    const byId = currentRegisterOrderId
      ? orders.find((o) => o.id === currentRegisterOrderId)
      : undefined;
    if (byId && byId.serviceStatus !== 'closed' && byId.serviceStatus !== 'canceled') {
      return byId;
    }
    return createDraftOrder('dine_in', null, 2);
  });

  const [receiptOrder, setReceiptOrder] = useState<Order | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [cloudSession, setCloudSession] = useState<BackendSession | null>(() => getSession());
  const [isCloudLoginOpen, setIsCloudLoginOpen] = useState(false);
  const [logoutConfirm, setLogoutConfirm] = useState<{ redirectToLogin?: boolean } | null>(null);

  const effectiveRole = useMemo(
    () => getEffectiveRole(cloudSession, activeOperator),
    [cloudSession, activeOperator]
  );
  const allowedNavs = useMemo(
    () => ALLOWED_NAVS_BY_ROLE[effectiveRole],
    [effectiveRole]
  );

  const salesCountByItem = useMemo(() => {
    const counts: Record<string, number> = {};
    const seenOrders = new Set<string>();
    const addOrder = (ord: Order) => {
      if (seenOrders.has(ord.id) || ord.serviceStatus === 'canceled') return;
      seenOrders.add(ord.id);
      for (const line of ord.lines || []) {
        if (line.voided) continue;
        const qty = line.quantity || 1;
        if (line.menuItemId) {
          counts[line.menuItemId] = (counts[line.menuItemId] || 0) + qty;
        }
        const lineLabel = String((line as any).itemName ?? (line as any).name ?? '').trim();
        if (lineLabel) {
          const nameKey = `name:${lineLabel.toLowerCase()}`;
          counts[nameKey] = (counts[nameKey] || 0) + qty;
        }
      }
    };
    // Only count completed/paid orders so Register tiles never jump around while taking an order
    for (const ord of orderHistory) addOrder(ord);
    for (const ord of orders) {
      if (ord.serviceStatus === 'closed' || ord.paymentStatus === 'paid') {
        addOrder(ord);
      }
    }
    return counts;
  }, [orders, orderHistory]);

  useEffect(() => startAutoSync(() => settings, 10_000), [settings]);
  useEffect(() => {
    if (cloudSession?.outlet && cloudSession.role !== 'CUSTOMER') {
      hydrateFromCloud().catch(() => undefined);
      syncDirtyOrders(settings).catch(() => undefined);
    }
  }, [cloudSession?.outlet?.id, cloudSession?.role, route.kind === 'app' ? route.nav : '']); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onCloudStateUpdated = () => {
      if (cloudSession?.outlet && cloudSession.role !== 'CUSTOMER') {
        hydrateFromCloud().catch(() => undefined);
      }
    };
    window.addEventListener('cafe-cloud-state-updated', onCloudStateUpdated);
    return () => window.removeEventListener('cafe-cloud-state-updated', onCloudStateUpdated);
  }, [cloudSession?.outlet?.id, cloudSession?.role, hydrateFromCloud]);

  const showToast = (
    message: string,
    type: 'info' | 'success' | 'warning' | 'error' = 'info'
  ) => {
    const id = `toast-${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev, { id, message, type }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  };

  const removeToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  useEffect(() => {
    registerQuotaErrorHandler(() => {
      showToast(
        'Browser storage is full. Export your CSVs from Settings, then reset demo data.',
        'error'
      );
    });
    return () => registerQuotaErrorHandler(null);
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      setRoute(parseHashRoute());
    };
    const onAuthChange = () => {
      setCloudSession(getSession());
    };
    window.addEventListener('hashchange', onHashChange);
    window.addEventListener(AUTH_EVENT, onAuthChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      window.removeEventListener(AUTH_EVENT, onAuthChange);
    };
  }, []);

  useEffect(() => {
    if (route.kind === 'legal') {
      document.title = `${route.page.charAt(0).toUpperCase() + route.page.slice(1)} · Urban Crave`;
    } else if (route.kind === 'partner') {
      document.title = 'Register Your Cafe · CravePOS';
    } else if (route.kind === 'unified_login') {
      document.title = 'Sign In · Urban Crave';
    } else if (route.kind === 'storefront_menu') {
      document.title = 'Menu · Urban Crave';
    } else if (route.kind === 'super_admin_login') {
      document.title = 'Platform Super-Admin · Urban Crave';
    } else if (route.kind === 'auth') {
      document.title = 'Sign In · Urban Crave';
    } else if (route.kind === 'landing') {
      document.title = 'Urban Crave · The Kitchen';
    } else {
      if (!isNavAllowed(effectiveRole, route.nav)) {
        const fallback = DEFAULT_NAV_BY_ROLE[effectiveRole];
        window.location.hash = `#/${fallback}`;
        return;
      }
      document.title = `${NAV_TITLES[route.nav]} · Urban Crave`;
    }
    window.scrollTo(0, 0);
    const timer = window.setTimeout(() => {
      document.getElementById('view-title')?.focus({ preventScroll: true });
    }, 20);
    return () => window.clearTimeout(timer);
  }, [route, effectiveRole]);

  const backStateRef = useRef({ route, isCloudLoginOpen, receiptOrder, effectiveRole, lastBackAt: 0 });
  backStateRef.current = {
    route,
    isCloudLoginOpen,
    receiptOrder,
    effectiveRole,
    lastBackAt: backStateRef.current.lastBackAt,
  };

  useEffect(() => {
    if (!cloudSession?.token) return;
    void initNativePushNotifications((title, body) => {
      showToast(`${title}: ${body}`, 'info');
    });
  }, [cloudSession?.token]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let handle: { remove: () => Promise<void> } | null = null;
    CapApp.addListener('backButton', () => {
      // 1. Let any open drawer/modal (Cart, Profile, QR, etc.) intercept Back first
      const backEvent = new CustomEvent('pos:android-back', { cancelable: true });
      window.dispatchEvent(backEvent);
      if (backEvent.defaultPrevented) {
        return;
      }

      const st = backStateRef.current;
      if (st.isCloudLoginOpen) {
        setIsCloudLoginOpen(false);
        return;
      }
      if (st.receiptOrder) {
        setReceiptOrder(null);
        return;
      }
      if (
        st.route.kind === 'super_admin_login' ||
        st.route.kind === 'unified_login' ||
        st.route.kind === 'partner' ||
        st.route.kind === 'legal' ||
        st.route.kind === 'auth'
      ) {
        window.location.hash = '#/';
        return;
      }
      if (st.route.kind === 'storefront_menu') {
        if (window.history.length > 1 && !cloudSession) {
          window.location.hash = '#/';
          return;
        }
        // Customer home screen: require double-back to exit
      }
      if (st.route.kind === 'app') {
        const homeNav = DEFAULT_NAV_BY_ROLE[st.effectiveRole];
        if (st.route.nav !== homeNav) {
          navigateTo(homeNav);
          return;
        }
        // Already on role's home workspace: require double-back to exit
      }
      const nowMs = Date.now();
      if (nowMs - st.lastBackAt < 2000) {
        CapApp.exitApp();
      } else {
        backStateRef.current.lastBackAt = nowMs;
        showToast('Press back again to exit', 'info');
      }
    }).then((h) => {
      handle = h;
    });
    return () => {
      handle?.remove();
    };
  }, []);

  const navigateTo = (nav: ActiveNav) => {
    window.location.hash = nav === 'menu' ? '#/pos-menu' : `#/${nav}`;
  };

  // Keep current order in step with storage
  useEffect(() => {
    if (currentOrder) {
      const match = orders.find((o) => o.id === currentOrder.id);
      if (match) {
        setCurrentOrder(match);
      }
    }
  }, [orders]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleUpdateCurrentOrder = (updated: Order) => {
    const saved = saveOrder(updated);
    if (saved.lines.some((l) => l.sent) || saved.payments.length > 0) {
      markOrderDirty(saved);
      if (saved.payments.length > 0) {
        syncDirtyOrders(settings).catch(() => undefined);
      }
    }
    setCurrentOrder(saved);
    setCurrentRegisterOrderId(saved.id);
  };

  const handleHoldOrder = (order: Order) => {
    saveOrder(order);
    showToast(`Order ${order.orderNumber} saved as draft`, 'info');
    const newDraft = createDraftOrder('dine_in', null, 2);
    setCurrentOrder(newDraft);
    setCurrentRegisterOrderId(newDraft.id);
  };

  const handleSendOrder = (order: Order, newlySentLines: OrderLine[]): boolean => {
    const check = canSend(
      newlySentLines.map((l) => ({ ...l, sent: false })),
      menuItems
    );
    if (check.ok === false) {
      showToast(
        `Not enough stock: ${check.itemName} has ${check.remaining} left.`,
        'error'
      );
      return false;
    }

    const saved = saveOrder(order);
    markOrderDirty(saved);
    setCurrentOrder(saved);
    setCurrentRegisterOrderId(saved.id);

    if (newlySentLines.length > 0 && isPrinterReady()) {
      const hadSentBefore = order.lines.some((l) => l.sent && !newlySentLines.some((n) => n.id === l.id));
      const kotNo = Math.max(1, order.timeline.filter((t) => t.description.includes('sent')).length);
      printBytes(buildKot(saved, newlySentLines, settings, kotNo, hadSentBefore)).catch(() => undefined);
    }

    if (order.type === 'dine_in' && order.tableNumber !== null) {
      const table = tables.find((t) => t.number === order.tableNumber);
      if (table && table.status !== 'seated') {
        saveTable({
          ...table,
          status: 'seated',
          currentOrderId: order.id,
          currentGuestCount: order.guestCount,
          seatedAt: table.seatedAt || new Date().toISOString(),
        });
      }
    }

    const menuMap = new Map<string, MenuItem>(menuItems.map((m) => [m.id, m]));
    const stockChanges: StockChange[] = [];
    const deductedByItem = new Map<string, number>();

    for (const line of newlySentLines) {
      const m = menuMap.get(line.menuItemId);
      if (!m || !m.trackStock) continue;
      deductedByItem.set(m.id, (deductedByItem.get(m.id) || 0) + line.quantity);
      stockChanges.push({
        menuItemId: m.id,
        change: -line.quantity,
        reason: 'sale',
        note: order.orderNumber,
      });
    }

    if (stockChanges.length > 0) {
      applyStockChanges(stockChanges);
      for (const [itemId, qty] of deductedByItem.entries()) {
        const m = menuMap.get(itemId);
        if (!m) continue;
        const nextQty = Math.max(0, m.stockOnHand - qty);
        if (nextQty === 0 && m.stockOnHand > 0) {
          showToast(`${m.name} is now 86'd.`, 'warning');
        } else if (nextQty > 0 && nextQty <= m.lowStockAt && m.stockOnHand > m.lowStockAt) {
          showToast(`${m.name} is running low: ${nextQty} left.`, 'warning');
        }
      }
    }

    return true;
  };

  const handleCloseOrder = (order: Order, opts?: { isPayLater?: boolean }) => {
    const nowIso = new Date().toISOString();
    const attachedCustomer = order.customerId
      ? customers.find((c) => c.id === order.customerId)
      : undefined;
    const dueCents = Math.max(0, order.totalDueCents - order.amountPaidCents);
    const closedOrder: Order = {
      ...order,
      customerPhone: order.customerPhone || attachedCustomer?.phone || null,
      serviceStatus: 'closed',
      closedAt: nowIso,
      timeline: [
        ...order.timeline,
        {
          timestamp: nowIso,
          description: opts?.isPayLater
            ? `Saved as Due (Pay Later) — ${formatCents(dueCents)}`
            : 'Order closed and finalized',
          operatorName: activeOperator.name,
        },
      ],
    };
    saveOrder(closedOrder);
    markOrderDirty(closedOrder);
    syncDirtyOrders(settings).catch(() => undefined);

    if (order.type === 'dine_in' && order.tableNumber !== null) {
      const table = tables.find((t) => t.number === order.tableNumber);
      if (table) {
        saveTable({
          ...table,
          status: 'needs_cleaning',
          currentOrderId: null,
          currentGuestCount: null,
          seatedAt: null,
        });
      }
    }

    if (!opts?.isPayLater) {
      if (isPrinterReady()) {
        printBytes(buildBill(closedOrder, settings, Boolean(settings.upiId))).catch(() => undefined);
      }
      showToast(
        order.type === 'dine_in' && order.tableNumber !== null
          ? `Order ${order.orderNumber} closed. Table set to Needs cleaning.`
          : `Order ${order.orderNumber} closed.`,
        'success'
      );
    }
    const newDraft = createDraftOrder('dine_in', null, 2);
    setCurrentOrder(newDraft);
    setCurrentRegisterOrderId(newDraft.id);
  };

  const handleSelectOrderForRegister = (order: Order) => {
    setCurrentOrder(order);
    setCurrentRegisterOrderId(order.id);
    navigateTo('register');
  };

  const handleSeatParty = (params: {
    tableNumber: number;
    guestCount: number;
    customerId: string | null;
    customerName: string | null;
    reservationId?: string;
    waitlistId?: string;
  }) => {
    const table = tables.find((t) => t.number === params.tableNumber);
    if (!table || (table.status !== 'available' && !(table.status === 'seated' && !table.currentOrderId))) {
      showToast(`Table ${params.tableNumber} is already occupied.`, 'error');
      return;
    }

    const customer = params.customerId
      ? customers.find((c) => c.id === params.customerId) || null
      : null;

    const draft = createDraftOrder(
      'dine_in',
      params.tableNumber,
      params.guestCount,
      customer,
      params.reservationId || null
    );
    if (!customer && params.customerName) {
      draft.customerName = params.customerName;
    }
    const savedOrder = saveOrder(draft);
    const nowIso = new Date().toISOString();

    saveTable({
      ...table,
      status: 'seated',
      currentOrderId: savedOrder.id,
      currentGuestCount: params.guestCount,
      seatedAt: nowIso,
    });

    if (params.reservationId) {
      const res = reservations.find((r) => r.id === params.reservationId);
      if (res) {
        saveReservation({
          ...res,
          status: 'seated',
          seatedAt: nowIso,
          tableId: table.id,
          orderId: savedOrder.id,
        });
      }
    }

    if (params.waitlistId) {
      const wl = waitlist.find((w) => w.id === params.waitlistId);
      if (wl) {
        saveWaitlistEntry({
          ...wl,
          status: 'seated',
          seatedAt: nowIso,
          tableId: table.id,
        });
      }
    }

    setCurrentOrder(savedOrder);
    setCurrentRegisterOrderId(savedOrder.id);
    navigateTo('register');
    showToast(
      `Seated ${params.customerName || 'Walk-in'}, party of ${params.guestCount}, at Table ${params.tableNumber}.`,
      'success'
    );
  };

  const handleStartOrderForCustomer = (customer: Customer) => {
    const newDraft = createDraftOrder('dine_in', null, 2, customer, null);
    const saved = saveOrder(newDraft);
    setCurrentOrder(saved);
    setCurrentRegisterOrderId(saved.id);
    navigateTo('register');
    showToast(`Started new order for ${customer.name}`, 'info');
  };

  const handleBumpLines = (orderId: string, lineIds: string[]) => {
    const readyOrder = bumpLines(orderId, lineIds);
    if (readyOrder) {
      markOrderDirty(readyOrder);
      syncDirtyOrders(settings).catch(() => undefined);
      const target =
        readyOrder.type === 'dine_in' && readyOrder.tableNumber !== null
          ? `T${readyOrder.tableNumber}`
          : 'Takeaway';
      showToast(`${readyOrder.orderNumber} · ${target} is ready for the pass.`, 'success');
    }
  };

  const activeTicketsCount = useMemo(
    () => buildTickets(orders, menuItems).activeTickets.length,
    [orders, menuItems]
  );

  const openOrdersCount = useMemo(
    () =>
      orders.filter(
        (o) =>
          o.serviceStatus !== 'closed' &&
          o.serviceStatus !== 'canceled' &&
          o.serviceStatus !== 'draft'
      ).length,
    [orders]
  );

  const waitlistCount = useMemo(
    () => waitlist.filter((w) => w.status === 'waiting' || w.status === 'notified').length,
    [waitlist]
  );

  const inventoryAlertCount = useMemo(
    () =>
      menuItems.filter(
        (m) => !m.archived && m.trackStock && (stockStatus(m) === 'low' || stockStatus(m) === 'out')
      ).length,
    [menuItems]
  );

  const happyHourLive = useMemo(
    () => activeScheduledRules(discountRules, now).length > 0,
    [discountRules, now]
  );

  const performLogoutCloud = (redirectToLogin = false) => {
    if (cloudSession?.refresh_token) authApi.logout(cloudSession.refresh_token);
    setSession(null);
    setCloudSession(null);
    setLogoutConfirm(null);
    showToast('Signed out successfully', 'info');
    if (redirectToLogin) {
      window.location.hash = '#/login';
    }
  };

  const requestLogoutCloud = (redirectToLogin = false) => {
    setLogoutConfirm({ redirectToLogin });
  };

  const logoutConfirmModalNode = logoutConfirm ? (
    <div
      className="fixed inset-0 z-[70] bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={() => setLogoutConfirm(null)}
    >
      <div
        className="bg-white rounded-2xl border border-[#E3D5BE] w-full max-w-sm p-5 space-y-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="space-y-1">
          <h3 className="font-serif text-[19px] font-bold text-[#2B1B12]">
            Confirm Log Out
          </h3>
          <p className="text-[13px] text-[#6B584C]">
            {cloudSession
              ? `You are signed in as ${cloudSession.name} (${cloudSession.role}). Are you sure you want to log out?`
              : 'Are you sure you want to log out?'}
          </p>
        </div>
        <div className="flex items-center gap-2.5 pt-1">
          <button
            type="button"
            onClick={() => setLogoutConfirm(null)}
            className="flex-1 h-11 rounded-xl border border-[#E3D5BE] bg-[#FAF6EE] hover:bg-[#EFE7D8] text-[#2B1B12] text-[14px] font-semibold cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => performLogoutCloud(Boolean(logoutConfirm.redirectToLogin))}
            className="flex-1 h-11 rounded-xl bg-[#AD3030] hover:bg-[#8E2424] text-white text-[14px] font-bold cursor-pointer"
          >
            Log Out
          </button>
        </div>
      </div>
    </div>
  ) : null;

  const loginModalNode = (
    <BackendLoginModal
      isOpen={isCloudLoginOpen}
      onClose={() => setIsCloudLoginOpen(false)}
      onSuccess={(s) => {
        setCloudSession(s);
        if (s.outlet) {
          hydrateFromCloud().catch(() => undefined);
        }
        showToast(`Signed in to ${s.outlet?.name || 'Platform Admin'} (${s.role})`, 'success');
        if (route.kind === 'landing') {
          navigateTo(DEFAULT_NAV_BY_ROLE[s.role]);
        }
      }}
    />
  );

  if (route.kind === 'auth') {
    return (
      <>
        <Suspense fallback={<CafeLoader3D fullScreen label="Opening sign in…" />}>
          <AuthFlow
            initialScreen={route.screen ?? 'login'}
            onSuccess={(s) => {
              setCloudSession(s);
              if (s.outlet) hydrateFromCloud().catch(() => undefined);
              showToast(`Welcome, ${s.name}`, 'success');
              navigateTo(DEFAULT_NAV_BY_ROLE[s.role]);
            }}
            onBack={() => {
              window.location.hash = '#/';
            }}
          />
        </Suspense>
        <Toast toasts={toasts} onDismiss={removeToast} />
      </>
    );
  }

  if (route.kind === 'legal') {
    return (
      <Suspense fallback={<CafeLoader3D fullScreen label="Loading…" />}>
        <LegalPage kind={route.page} />
      </Suspense>
    );
  }

  if (route.kind === 'partner') {
    return (
      <>
        <Suspense fallback={<CafeLoader3D fullScreen label="Loading…" />}>
          <PartnerApplyPage />
        </Suspense>
        <Toast toasts={toasts} onDismiss={removeToast} />
      </>
    );
  }

  if (route.kind === 'unified_login') {
    return (
      <>
        <Suspense fallback={<CafeLoader3D fullScreen label="Opening sign in…" />}>
          <UnifiedLoginPage
            initialMode={route.mode ?? 'login'}
            redirectPath={route.redirect}
            pendingAddSlug={route.addSlug}
            cafeSlug={route.cafeSlug}
            onAuthComplete={(s, targetHash) => {
              setCloudSession(s);
              if (s.outlet && s.role !== 'CUSTOMER') hydrateFromCloud().catch(() => undefined);
              showToast(`Welcome, ${s.name}`, 'success');
              window.location.hash = targetHash;
            }}
          />
        </Suspense>
        <Toast toasts={toasts} onDismiss={removeToast} />
      </>
    );
  }

  if (
    route.kind === 'storefront_menu' &&
    (!cloudSession || cloudSession.role === 'CUSTOMER' || route.openCart || Boolean(route.addSlug) || Boolean(route.tableLabel) || (route.cafeSlug && route.cafeSlug !== 'urban-crave'))
  ) {
    return (
      <>
        <Suspense fallback={<CafeLoader3D fullScreen label="Loading menu…" />}>
          <StorefrontMenuPage
            cafeSlug={route.cafeSlug || 'urban-crave'}
            tableLabel={route.tableLabel || null}
            menuItems={menuItems}
            session={cloudSession}
            initialAddSlug={route.addSlug}
            openCartInitially={Boolean(route.openCart)}
            onLogout={(skipConfirm) => (skipConfirm ? performLogoutCloud(false) : requestLogoutCloud(false))}
          />
        </Suspense>
        {logoutConfirmModalNode}
        <Toast toasts={toasts} onDismiss={removeToast} />
      </>
    );
  }

  // Strict React Route Guard: Customers cannot access POS/KDS/Admin portals
  if (cloudSession?.role === 'CUSTOMER' && route.kind === 'app') {
    window.location.hash = '#/menu';
    return null;
  }

  if (route.kind === 'super_admin_login') {
    if (cloudSession?.role === 'SUPER_ADMIN') {
      return (
        <Suspense fallback={<CafeLoader3D fullScreen label="Loading admin…" />}>
          <SuperAdminView onShowToast={showToast} />
        </Suspense>
      );
    }
    return (
      <>
        <Suspense fallback={<CafeLoader3D fullScreen label="Opening admin…" />}>
          <SuperAdminLoginView
            onSuccess={(s) => {
              setCloudSession(s);
              navigateTo('admin');
              showToast('Signed in as Platform Super-Admin', 'success');
            }}
            onBackToPos={() => {
              window.location.hash = '#/';
            }}
          />
        </Suspense>
        <Toast toasts={toasts} onDismiss={removeToast} />
      </>
    );
  }

  if (route.kind === 'landing') {
    return (
      <>
        <Suspense fallback={<CafeLoader3D fullScreen label="Warming up the kitchen…" />}>
          <Landing
            orderHistory={orderHistory}
            orders={orders}
            menuItems={menuItems}
            categories={categories}
            shifts={shifts}
            settings={settings}
            cloudSession={cloudSession}
            effectiveRole={effectiveRole}
            onOpenCloudLogin={() => { window.location.hash = '#/auth/login'; }}
            onLogoutCloud={() => requestLogoutCloud(false)}
            onNavigate={navigateTo}
          />
        </Suspense>
        <Suspense fallback={null}>{loginModalNode}</Suspense>
        {logoutConfirmModalNode}
        <Toast toasts={toasts} onDismiss={removeToast} />
      </>
    );
  }

  const effectiveAppNav: ActiveNav =
    route.kind === 'storefront_menu'
      ? 'menu'
      : route.nav === 'admin' && (effectiveRole === 'CAFE_ADMIN' || effectiveRole === 'OWNER')
        ? 'dashboard'
        : route.nav;

  return (
    <Suspense fallback={<CafeLoader3D fullScreen label="Loading POS…" />}>
    <div className="min-h-screen flex bg-[#FAF6EE] text-[#2B1B12] font-sans antialiased selection:bg-[#FDF4E7] selection:text-[#6E1414]">
      <Navigation
        activeNav={effectiveAppNav}
        onSelectNav={navigateTo}
        allowedNavs={allowedNavs}
        restaurantName={settings.name}
        operators={operators}
        activeOperator={activeOperator}
        onSelectOperator={(opId) => setActiveOperatorId(opId)}
        currentShift={currentShift}
        openOrdersCount={openOrdersCount}
        activeTicketsCount={activeTicketsCount}
        waitlistCount={waitlistCount}
        inventoryAlertCount={inventoryAlertCount}
        happyHourLive={happyHourLive}
        cloudLabel={
          cloudSession
            ? `${cloudSession.name} (${cloudSession.role}${cloudSession.outlet?.slug ? ` · ${cloudSession.outlet.slug}` : ''})`
            : 'Cloud Login'
        }
        onOpenCloudLogin={() => {
          if (cloudSession) {
            requestLogoutCloud(true);
          } else {
            window.location.hash = '#/login';
          }
        }}
      >
        <div className="flex-1 flex flex-col min-h-0 h-full overflow-hidden">
          {effectiveAppNav === 'register' && (
            <RegisterView
              currentOrder={currentOrder}
              menuItems={menuItems}
              salesCountByItem={salesCountByItem}
              categories={categories}
              modifierGroups={modifierGroups}
              tables={tables}
              customers={customers}
              operators={operators}
              activeOperator={activeOperator}
              settings={settings}
              currentShift={currentShift}
              discountRules={discountRules}
              onSaveSettings={saveSettings}
              onUpdateOrder={handleUpdateCurrentOrder}
              onHoldOrder={handleHoldOrder}
              onSendOrder={handleSendOrder}
              onCloseOrder={handleCloseOrder}
              onOpenReceipt={(ord) => setReceiptOrder(ord)}
              onShowToast={showToast}
            />
          )}

          {effectiveAppNav === 'orders' && (
            <OrdersView
              orders={orders}
              operators={operators}
              settings={settings}
              activeOperator={activeOperator}
              currentShift={currentShift}
              onSelectOrderForRegister={handleSelectOrderForRegister}
              onUpdateOrder={(ord) => {
                const s = saveOrder(ord);
                markOrderDirty(s);
                syncDirtyOrders(settings).catch(() => undefined);
                if (s.serviceStatus === 'canceled' && s.tableNumber !== null) {
                  const tbl = tables.find((t) => t.number === s.tableNumber && t.currentOrderId === s.id);
                  if (tbl) {
                    saveTable({
                      ...tbl,
                      status: 'available',
                      currentOrderId: null,
                      currentGuestCount: null,
                      seatedAt: null,
                    });
                  }
                }
                return s;
              }}
              onOpenReceipt={(ord) => setReceiptOrder(ord)}
              onRefreshCloud={() => hydrateFromCloud().catch(() => undefined)}
              onShowToast={showToast}
            />
          )}

          {effectiveAppNav === 'kitchen' && (
            <KitchenView
              orders={orders}
              menuItems={menuItems}
              modifierGroups={modifierGroups}
              settings={settings}
              onBumpLines={handleBumpLines}
              onUnbumpLines={unbumpLines}
              onShowToast={showToast}
              onToggleItemStock={(item, available) => {
                saveMenuItem({ ...item, available });
                showToast(
                  `${item.name} marked ${available ? 'In Stock' : 'Out of Stock'}`,
                  available ? 'success' : 'warning'
                );
              }}
              onNavigateRegister={() => navigateTo('register')}
            />
          )}

          {effectiveAppNav === 'tables' && (
            <TablesView
              tables={tables}
              orders={orders}
              reservations={reservations}
              activeOperator={activeOperator}
              settings={settings}
              onUpdateTable={(t) => saveTable(t)}
              onUpdateTablesBatch={(batch) => saveTablesBatch(batch)}
              onUpdateOrder={(ord) => {
                const s = saveOrder(ord);
                markOrderDirty(s);
                syncDirtyOrders(settings).catch(() => undefined);
                return s;
              }}
              onSeatParty={handleSeatParty}
              onOpenOrderInRegister={handleSelectOrderForRegister}
              onShowToast={showToast}
            />
          )}

          {effectiveAppNav === 'reservations' && (
            <ReservationsView
              reservations={reservations}
              waitlist={waitlist}
              tables={tables}
              customers={customers}
              orders={orders}
              onSaveReservation={saveReservation}
              onSaveWaitlistEntry={saveWaitlistEntry}
              onSeatParty={handleSeatParty}
              onOpenOrder={handleSelectOrderForRegister}
              onOpenCustomer={() => navigateTo('customers')}
              onShowToast={showToast}
            />
          )}

          {effectiveAppNav === 'menu' && (
            <MenuView
              menuItems={menuItems}
              categories={categories}
              modifierGroups={modifierGroups}
              onSaveMenuItem={(item) => saveMenuItem(item)}
              onSaveCategory={(cat) => saveCategory(cat)}
              onSaveCategoriesBatch={(batch) => saveCategoriesBatch(batch)}
              onSaveModifierGroup={(group) => saveModifierGroup(group)}
              onApplyStockChanges={applyStockChanges}
              onShowToast={showToast}
            />
          )}

          {effectiveAppNav === 'inventory' && (
            <InventoryView
              menuItems={menuItems}
              stockLog={stockLog}
              onApplyStockChanges={applyStockChanges}
              onSaveMenuItem={saveMenuItem}
              onShowToast={showToast}
            />
          )}

          {effectiveAppNav === 'discounts' && (
            <DiscountsView
              discountRules={discountRules}
              categories={categories}
              menuItems={menuItems}
              orders={orders}
              orderHistory={orderHistory}
              settings={settings}
              onSaveRule={saveDiscountRule}
              onDeleteRule={deleteDiscountRule}
              onSaveSettings={saveSettings}
              onShowToast={showToast}
            />
          )}

          {effectiveAppNav === 'customers' && (
            <CustomersView
              customers={customers}
              orders={orders}
              settings={settings}
              activeOperator={activeOperator}
              onSaveCustomer={(c) => saveCustomer(c)}
              onUpdateOrder={(ord) => {
                const s = saveOrder(ord);
                markOrderDirty(s);
                syncDirtyOrders(settings).catch(() => undefined);
                return s;
              }}
              onStartOrderForCustomer={handleStartOrderForCustomer}
              onViewOrderDetail={(ord) => setReceiptOrder(ord)}
              onShowToast={showToast}
            />
          )}

          {effectiveAppNav === 'reports' && (
            <Suspense fallback={<CafeLoader3D label="Loading reports…" />}>
              <ReportsView
                orders={orders}
                orderHistory={orderHistory}
                shifts={shifts}
                menuItems={menuItems}
                categories={categories}
                settings={settings}
                initialZOpen={route.kind === 'app' && Boolean(route.zReportToday)}
              />
            </Suspense>
          )}

          {effectiveAppNav === 'shifts' && (
            <ShiftsView
              shifts={shifts}
              currentShift={currentShift}
              activeOperator={activeOperator}
              orders={orders}
              onOpenShift={(float, notes) => openShift(float, notes)}
              onCloseShift={(counted, notes) => closeShift(counted, notes)}
              onAddCashMovement={(type, amount, reason) =>
                addCashMovement(type, amount, reason)
              }
              onShowToast={showToast}
            />
          )}

          {effectiveAppNav === 'expenses' && <ExpensesView onShowToast={showToast} />}
          {effectiveAppNav === 'dashboard' && (
            <OwnerDashboardView
              orders={orders}
              orderHistory={orderHistory}
              onShowToast={showToast}
            />
          )}
          {effectiveAppNav === 'admin' && <SuperAdminView onShowToast={showToast} />}

          {effectiveAppNav === 'settings' && (
            <SettingsView
              settings={settings}
              operators={operators}
              storageBytesUsed={storageBytesUsed}
              onSaveSettings={(s) => saveSettings(s)}
              onSaveOperators={(ops) => saveOperators(ops)}
              onExportCSV={(type) => exportCSV(type)}
              onResetDemoData={() => {
                const seed = resetAllData();
                const l6 = seed.orders.find((o) => o.id === seed.currentRegisterOrderId);
                if (l6) setCurrentOrder(l6);
                showToast('Demo data restored to initial state', 'success');
              }}
              onShowToast={showToast}
            />
          )}
        </div>
      </Navigation>

      <ReceiptModal
        isOpen={receiptOrder !== null}
        order={receiptOrder}
        settings={settings}
        onClose={() => setReceiptOrder(null)}
      />

      <IncomingOrdersBanner
        session={cloudSession}
        settings={settings}
        activeNav={effectiveAppNav}
        onViewOrders={() => navigateTo('orders')}
        onAcceptOrder={(o) => saveOrder(o, { preserveLocalMetadata: true })}
        onShowToast={showToast}
      />
      {loginModalNode}
      {logoutConfirmModalNode}
      <Toast toasts={toasts} onDismiss={removeToast} />
    </div>
    </Suspense>
  );
}

export default App;
