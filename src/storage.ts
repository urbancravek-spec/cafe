import { useState, useCallback, useEffect, useMemo } from 'react';
import {
  RestaurantSettings,
  Operator,
  Category,
  ModifierGroup,
  MenuItem,
  RestaurantTable,
  Customer,
  Order,
  Shift,
  Reservation,
  WaitlistEntry,
  DiscountRule,
  StockLogEntry,
  StockChange,
} from './types';
import { buildSeed, normalizeDishImageUrl } from './demoData';
import { formatCents, recalculateOrderTotals } from './lib/totals';
import { fetchCloudSnapshot, mapBackendOrderToPosOrder, pushCatalog, pushSettings, pushState, pushTables } from './lib/backend';

export { formatCents, recalculateOrderTotals };

export const STORAGE_KEYS = {
  SETTINGS: 'counter_pos_settings_v2',
  OPERATORS: 'counter_pos_operators_v2',
  ACTIVE_OPERATOR_ID: 'counter_pos_active_operator_id_v2',
  CATEGORIES: 'counter_pos_categories_v2',
  MODIFIER_GROUPS: 'counter_pos_modifier_groups_v2',
  MENU_ITEMS: 'counter_pos_menu_items_v2',
  TABLES: 'counter_pos_tables_v2',
  CUSTOMERS: 'counter_pos_customers_v2',
  SHIFTS: 'counter_pos_shifts_v2',
  ORDERS: 'counter_pos_orders_v2',
  ORDER_HISTORY: 'counter_pos_order_history_v2',
  RESERVATIONS: 'counter_pos_reservations_v2',
  WAITLIST: 'counter_pos_waitlist_v2',
  DISCOUNT_RULES: 'counter_pos_discount_rules_v2',
  STOCK_LOG: 'counter_pos_stock_log_v2',
  CURRENT_REGISTER_ORDER_ID: 'counter_pos_current_reg_order_id_v2',
  SEEDED_AT: 'counter_pos_seeded_at_v3',
} as const;

let quotaHandler: (() => void) | null = null;
export function registerQuotaErrorHandler(fn: (() => void) | null) {
  quotaHandler = fn;
}

export function writeKey(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (err) {
    if (
      err instanceof DOMException &&
      (err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014)
    ) {
      quotaHandler?.();
    }
    return false;
  }
}

function readJson<T>(key: string, fallback: T): T {
  const raw = localStorage.getItem(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeMenuItems(items: MenuItem[]): MenuItem[] {
  return items.map((item) => {
    const normalizedImage = normalizeDishImageUrl(item.image);
    return normalizedImage === item.image ? item : { ...item, image: normalizedImage };
  });
}

function removeV1Keys() {
  const toDelete: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith('counter_pos_') && (k.endsWith('_v1') || k.endsWith('_v2'))) {
      toDelete.push(k);
    }
  }
  for (const k of toDelete) {
    localStorage.removeItem(k);
  }
}

function writeSeedToStorage(seed: ReturnType<typeof buildSeed>) {
  writeKey(STORAGE_KEYS.SETTINGS, JSON.stringify(seed.settings));
  writeKey(STORAGE_KEYS.OPERATORS, JSON.stringify(seed.operators));
  writeKey(STORAGE_KEYS.ACTIVE_OPERATOR_ID, seed.operators[0].id);
  writeKey(STORAGE_KEYS.CATEGORIES, JSON.stringify(seed.categories));
  writeKey(STORAGE_KEYS.MODIFIER_GROUPS, JSON.stringify(seed.modifierGroups));
  writeKey(STORAGE_KEYS.MENU_ITEMS, JSON.stringify(seed.menuItems));
  writeKey(STORAGE_KEYS.TABLES, JSON.stringify(seed.tables));
  writeKey(STORAGE_KEYS.CUSTOMERS, JSON.stringify(seed.customers));
  writeKey(STORAGE_KEYS.SHIFTS, JSON.stringify(seed.shifts));
  writeKey(STORAGE_KEYS.ORDERS, JSON.stringify(seed.orders));
  writeKey(STORAGE_KEYS.ORDER_HISTORY, JSON.stringify(seed.orderHistory));
  writeKey(STORAGE_KEYS.RESERVATIONS, JSON.stringify(seed.reservations));
  writeKey(STORAGE_KEYS.WAITLIST, JSON.stringify(seed.waitlist));
  writeKey(STORAGE_KEYS.DISCOUNT_RULES, JSON.stringify(seed.discountRules));
  writeKey(STORAGE_KEYS.STOCK_LOG, JSON.stringify(seed.stockLog));
  writeKey(STORAGE_KEYS.CURRENT_REGISTER_ORDER_ID, seed.currentRegisterOrderId);
  writeKey(STORAGE_KEYS.SEEDED_AT, new Date().toISOString());
}

function ensureSeeded(): ReturnType<typeof buildSeed> | null {
  if (!localStorage.getItem(STORAGE_KEYS.SEEDED_AT)) {
    removeV1Keys();
    const seed = buildSeed(new Date());
    writeSeedToStorage(seed);
    return seed;
  }
  return null;
}

export function formatTime(isoString: string): string {
  try {
    const d = new Date(isoString);
    return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  } catch {
    return isoString;
  }
}

export function formatDateTime(isoString: string): string {
  try {
    const d = new Date(isoString);
    return d.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return isoString;
  }
}

function downloadCSV(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function exportOrdersCSV(orders: Order[], filename = `counter_pos_orders_${new Date().toISOString().split('T')[0]}.csv`): void {
  const headers = [
    'Order Number',
    'Opened At',
    'Closed At',
    'Type',
    'Table',
    'Guests',
    'Customer',
    'Operator',
    'Service Status',
    'Payment Status',
    'Subtotal',
    'Discounts',
    'Comps',
    'Net',
    'Service Charge',
    'Tax',
    'Total Due',
    'Amount Paid',
    'Refunded',
  ];
  const rows = orders.map((o) => {
    const net = Math.max(0, o.subtotalCents - o.discountCents);
    return [
      o.orderNumber,
      o.openedAt,
      o.closedAt || '',
      o.type,
      o.tableNumber ? String(o.tableNumber) : 'Takeaway',
      String(o.guestCount),
      o.customerName || '',
      o.operatorName,
      o.serviceStatus,
      o.paymentStatus,
      (o.subtotalCents / 100).toFixed(2),
      ((o.lineDiscountCents + o.orderDiscountCents) / 100).toFixed(2),
      (o.compCents / 100).toFixed(2),
      (net / 100).toFixed(2),
      (o.serviceChargeCents / 100).toFixed(2),
      (o.taxCents / 100).toFixed(2),
      (o.totalDueCents / 100).toFixed(2),
      (o.amountPaidCents / 100).toFixed(2),
      (o.refundedAmountCents / 100).toFixed(2),
    ];
  });
  const csv = [headers, ...rows]
    .map((r) => r.map((f) => `"${String(f).replace(/"/g, '""')}"`).join(','))
    .join('\n');
  downloadCSV(filename, csv);
}

export function exportPaymentsCSV(orders: Order[]): void {
  const headers = ['Timestamp', 'Order Number', 'Method', 'Amount', 'Tip', 'Tendered', 'Change Due', 'Operator', 'Shift ID'];
  const rows: string[][] = [];
  orders.forEach((o) => {
    o.payments.forEach((p) => {
      rows.push([
        p.timestamp,
        o.orderNumber,
        p.method,
        (p.amountCents / 100).toFixed(2),
        ((p.tipCents || 0) / 100).toFixed(2),
        p.tenderedCents ? (p.tenderedCents / 100).toFixed(2) : '',
        p.changeDueCents ? (p.changeDueCents / 100).toFixed(2) : '',
        p.operatorName,
        p.shiftId || '',
      ]);
    });
  });
  const csv = [headers, ...rows]
    .map((r) => r.map((f) => `"${String(f).replace(/"/g, '""')}"`).join(','))
    .join('\n');
  downloadCSV(`counter_pos_payments_${new Date().toISOString().split('T')[0]}.csv`, csv);
}

export function exportShiftsCSV(shifts: Shift[]): void {
  const headers = ['Shift ID', 'Operator', 'Status', 'Opened At', 'Closed At', 'Float', 'Cash Sales', 'Cash Refunds', 'Paid In', 'Paid Out', 'Expected Cash', 'Counted Cash', 'Variance', 'Note'];
  const rows = shifts.map((s) => [
    s.id,
    s.operatorName,
    s.status,
    s.openedAt,
    s.closedAt || '',
    (s.openingFloatCents / 100).toFixed(2),
    (s.cashSalesCents / 100).toFixed(2),
    (s.cashRefundsCents / 100).toFixed(2),
    (s.paidInCents / 100).toFixed(2),
    (s.paidOutCents / 100).toFixed(2),
    (s.expectedCashCents / 100).toFixed(2),
    s.countedCashCents !== null ? (s.countedCashCents / 100).toFixed(2) : '',
    s.varianceCents !== null ? (s.varianceCents / 100).toFixed(2) : '',
    s.varianceNote || '',
  ]);
  const csv = [headers, ...rows]
    .map((r) => r.map((f) => `"${String(f).replace(/"/g, '""')}"`).join(','))
    .join('\n');
  downloadCSV(`counter_pos_shifts_${new Date().toISOString().split('T')[0]}.csv`, csv);
}

export function exportMenuCSV(menuItems: MenuItem[], categories: Category[]): void {
  const headers = ['Code', 'Name', 'Category', 'Station', 'Price', 'Tax Category', 'Available', 'Track Stock', 'On Hand', 'Par', 'Description'];
  const catMap = new Map(categories.map((c) => [c.id, c.name]));
  const rows = menuItems.map((m) => [
    m.code,
    m.name,
    catMap.get(m.category) || m.category,
    m.station,
    (m.priceCents / 100).toFixed(2),
    m.taxCategory,
    m.available ? 'Yes' : 'No',
    m.trackStock ? 'Yes' : 'No',
    String(m.stockOnHand),
    String(m.parLevel),
    m.description,
  ]);
  const csv = [headers, ...rows]
    .map((r) => r.map((f) => `"${String(f).replace(/"/g, '""')}"`).join(','))
    .join('\n');
  downloadCSV(`counter_pos_menu_${new Date().toISOString().split('T')[0]}.csv`, csv);
}

export function exportCustomersCSV(customers: Customer[]): void {
  const headers = ['Name', 'Phone', 'Email', 'Orders', 'Last Visit', 'Net Spend', 'Notes'];
  const rows = customers.map((c) => [
    c.name,
    c.phone,
    c.email,
    String(c.orderCount),
    c.lastVisit || '',
    (c.netPaidCents / 100).toFixed(2),
    c.serviceNotes,
  ]);
  const csv = [headers, ...rows]
    .map((r) => r.map((f) => `"${String(f).replace(/"/g, '""')}"`).join(','))
    .join('\n');
  downloadCSV(`counter_pos_customers_${new Date().toISOString().split('T')[0]}.csv`, csv);
}

export function computeStorageBytesUsed(): number {
  let chars = 0;
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith('counter_pos_')) {
      const v = localStorage.getItem(k) || '';
      chars += k.length + v.length;
    }
  }
  return chars * 2;
}

function normalizeTables(raw: RestaurantTable[]): RestaurantTable[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((t, idx) => {
    const rawCap = Number((t as any)?.capacity ?? (t as any)?.seats);
    const capacity = Number.isFinite(rawCap) && rawCap > 0 ? Math.round(rawCap) : 4;
    const rawNum = Number(t?.number);
    const number = Number.isFinite(rawNum) && rawNum > 0 ? Math.round(rawNum) : idx + 1;
    const guestRaw = t?.currentGuestCount;
    const currentGuestCount =
      guestRaw !== null && guestRaw !== undefined && Number.isFinite(Number(guestRaw)) && Number(guestRaw) > 0
        ? Math.round(Number(guestRaw))
        : null;
    return {
      ...t,
      number,
      capacity,
      shape: t?.shape || 'square',
      area: t?.area || 'Dining room',
      currentGuestCount,
    };
  });
}

export function useStorage() {
  const initialSeed = useMemo(() => ensureSeeded(), []);

  const [settings, setSettingsState] = useState<RestaurantSettings>(() => {
    if (initialSeed) return initialSeed.settings;
    const loaded = readJson(STORAGE_KEYS.SETTINGS, buildSeed(new Date()).settings);
    if (loaded.name === 'Counter Bistro' || loaded.name === 'Urban Crave' && !loaded.receiptHeader) {
      const migrated: RestaurantSettings = {
        ...loaded,
        name: loaded.name === 'Counter Bistro' ? 'Urban Crave' : loaded.name,
        restaurantName: loaded.restaurantName === 'Counter Bistro' || !loaded.restaurantName ? 'Urban Crave' : loaded.restaurantName,
        address: loaded.address === '142 Elm Street, Maplewood' ? 'The Kitchen · Continental · Italian · Chinese' : loaded.address,
        receiptHeader: loaded.receiptHeader || 'URBAN CRAVE — THE KITCHEN',
        upiId: loaded.upiId || 'urbancrave@upi',
      };
      writeKey(STORAGE_KEYS.SETTINGS, JSON.stringify(migrated));
      return migrated;
    }
    return loaded;
  });
  const [operators, setOperatorsState] = useState<Operator[]>(() =>
    initialSeed ? initialSeed.operators : readJson(STORAGE_KEYS.OPERATORS, [])
  );
  const [activeOperatorId, setActiveOperatorIdState] = useState<string>(() =>
    localStorage.getItem(STORAGE_KEYS.ACTIVE_OPERATOR_ID) || 'op-1'
  );
  const [categories, setCategoriesState] = useState<Category[]>(() =>
    initialSeed ? initialSeed.categories : readJson(STORAGE_KEYS.CATEGORIES, [])
  );
  const [modifierGroups, setModifierGroupsState] = useState<ModifierGroup[]>(() =>
    initialSeed ? initialSeed.modifierGroups : readJson(STORAGE_KEYS.MODIFIER_GROUPS, [])
  );
  const [menuItems, setMenuItemsState] = useState<MenuItem[]>(() =>
    initialSeed
      ? initialSeed.menuItems
      : normalizeMenuItems(readJson(STORAGE_KEYS.MENU_ITEMS, []))
  );
  const [tables, setTablesState] = useState<RestaurantTable[]>(() =>
    normalizeTables(initialSeed ? initialSeed.tables : readJson(STORAGE_KEYS.TABLES, []))
  );
  const [customers, setCustomersState] = useState<Customer[]>(() =>
    initialSeed ? initialSeed.customers : readJson(STORAGE_KEYS.CUSTOMERS, [])
  );
  const [shifts, setShiftsState] = useState<Shift[]>(() =>
    initialSeed ? initialSeed.shifts : readJson(STORAGE_KEYS.SHIFTS, [])
  );
  const [orders, setOrdersState] = useState<Order[]>(() =>
    initialSeed ? initialSeed.orders : readJson(STORAGE_KEYS.ORDERS, [])
  );
  const [orderHistory, setOrderHistoryState] = useState<Order[]>(() =>
    initialSeed ? initialSeed.orderHistory : readJson(STORAGE_KEYS.ORDER_HISTORY, [])
  );
  const [reservations, setReservationsState] = useState<Reservation[]>(() =>
    initialSeed ? initialSeed.reservations : readJson(STORAGE_KEYS.RESERVATIONS, [])
  );
  const [waitlist, setWaitlistState] = useState<WaitlistEntry[]>(() =>
    initialSeed ? initialSeed.waitlist : readJson(STORAGE_KEYS.WAITLIST, [])
  );
  const [discountRules, setDiscountRulesState] = useState<DiscountRule[]>(() =>
    initialSeed ? initialSeed.discountRules : readJson(STORAGE_KEYS.DISCOUNT_RULES, [])
  );
  const [stockLog, setStockLogState] = useState<StockLogEntry[]>(() =>
    initialSeed ? initialSeed.stockLog : readJson(STORAGE_KEYS.STOCK_LOG, [])
  );
  const [currentRegisterOrderId, setCurrentRegisterOrderIdState] = useState<string>(() =>
    localStorage.getItem(STORAGE_KEYS.CURRENT_REGISTER_ORDER_ID) || ''
  );
  const [storageBytesUsed, setStorageBytesUsed] = useState<number>(() => computeStorageBytesUsed());

  const refreshStorageBytes = useCallback(() => {
    setStorageBytesUsed(computeStorageBytesUsed());
  }, []);

  // Cross-tab live updates
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (!e.key || !e.key.startsWith('counter_pos_') || !e.key.endsWith('_v2')) return;
      switch (e.key) {
        case STORAGE_KEYS.SETTINGS:
          setSettingsState((prev) => readJson(STORAGE_KEYS.SETTINGS, prev));
          break;
        case STORAGE_KEYS.OPERATORS:
          setOperatorsState((prev) => readJson(STORAGE_KEYS.OPERATORS, prev));
          break;
        case STORAGE_KEYS.ACTIVE_OPERATOR_ID:
          setActiveOperatorIdState(localStorage.getItem(STORAGE_KEYS.ACTIVE_OPERATOR_ID) || 'op-1');
          break;
        case STORAGE_KEYS.CATEGORIES:
          setCategoriesState((prev) => readJson(STORAGE_KEYS.CATEGORIES, prev));
          break;
        case STORAGE_KEYS.MODIFIER_GROUPS:
          setModifierGroupsState((prev) => readJson(STORAGE_KEYS.MODIFIER_GROUPS, prev));
          break;
        case STORAGE_KEYS.MENU_ITEMS:
          setMenuItemsState((prev) =>
            normalizeMenuItems(readJson(STORAGE_KEYS.MENU_ITEMS, prev))
          );
          break;
        case STORAGE_KEYS.TABLES:
          setTablesState((prev) => normalizeTables(readJson(STORAGE_KEYS.TABLES, prev)));
          break;
        case STORAGE_KEYS.CUSTOMERS:
          setCustomersState((prev) => readJson(STORAGE_KEYS.CUSTOMERS, prev));
          break;
        case STORAGE_KEYS.SHIFTS:
          setShiftsState((prev) => readJson(STORAGE_KEYS.SHIFTS, prev));
          break;
        case STORAGE_KEYS.ORDERS:
          setOrdersState((prev) => readJson(STORAGE_KEYS.ORDERS, prev));
          break;
        case STORAGE_KEYS.ORDER_HISTORY:
          setOrderHistoryState((prev) => readJson(STORAGE_KEYS.ORDER_HISTORY, prev));
          break;
        case STORAGE_KEYS.RESERVATIONS:
          setReservationsState((prev) => readJson(STORAGE_KEYS.RESERVATIONS, prev));
          break;
        case STORAGE_KEYS.WAITLIST:
          setWaitlistState((prev) => readJson(STORAGE_KEYS.WAITLIST, prev));
          break;
        case STORAGE_KEYS.DISCOUNT_RULES:
          setDiscountRulesState((prev) => readJson(STORAGE_KEYS.DISCOUNT_RULES, prev));
          break;
        case STORAGE_KEYS.STOCK_LOG:
          setStockLogState((prev) => readJson(STORAGE_KEYS.STOCK_LOG, prev));
          break;
        case STORAGE_KEYS.CURRENT_REGISTER_ORDER_ID:
          setCurrentRegisterOrderIdState(localStorage.getItem(STORAGE_KEYS.CURRENT_REGISTER_ORDER_ID) || '');
          break;
      }
      refreshStorageBytes();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [refreshStorageBytes]);

  const activeOperator =
    operators.find((o) => o.id === activeOperatorId) || operators[0];
  const currentShift = shifts.find((s) => s.status === 'open');

  const saveSettingsFn = useCallback((newSettings: RestaurantSettings) => {
    setSettingsState(newSettings);
    writeKey(STORAGE_KEYS.SETTINGS, JSON.stringify(newSettings));
    pushSettings(newSettings);
    refreshStorageBytes();
  }, [refreshStorageBytes]);

  const saveOperatorsFn = useCallback((newOperators: Operator[]) => {
    setOperatorsState(newOperators);
    writeKey(STORAGE_KEYS.OPERATORS, JSON.stringify(newOperators));
    pushState('operators', newOperators);
    refreshStorageBytes();
  }, [refreshStorageBytes]);

  const setActiveOperatorIdFn = useCallback((id: string) => {
    setActiveOperatorIdState(id);
    writeKey(STORAGE_KEYS.ACTIVE_OPERATOR_ID, id);
  }, []);

  const setCurrentRegisterOrderIdFn = useCallback((id: string) => {
    setCurrentRegisterOrderIdState(id);
    writeKey(STORAGE_KEYS.CURRENT_REGISTER_ORDER_ID, id);
  }, []);

  const saveMenuItemFn = useCallback((item: MenuItem) => {
    setMenuItemsState((prev) => {
      const exists = prev.some((m) => m.id === item.id);
      const next = exists ? prev.map((m) => (m.id === item.id ? item : m)) : [...prev, item];
      writeKey(STORAGE_KEYS.MENU_ITEMS, JSON.stringify(next));
      pushCatalog(categories, next, modifierGroups);
      return next;
    });
    refreshStorageBytes();
  }, [categories, modifierGroups, refreshStorageBytes]);

  const saveCategoryFn = useCallback((cat: Category) => {
    setCategoriesState((prev) => {
      const exists = prev.some((c) => c.id === cat.id);
      const next = exists ? prev.map((c) => (c.id === cat.id ? cat : c)) : [...prev, cat];
      writeKey(STORAGE_KEYS.CATEGORIES, JSON.stringify(next));
      pushCatalog(next, menuItems, modifierGroups);
      return next;
    });
    refreshStorageBytes();
  }, [menuItems, modifierGroups, refreshStorageBytes]);

  const saveCategoriesBatchFn = useCallback((newCategories: Category[]) => {
    setCategoriesState(newCategories);
    writeKey(STORAGE_KEYS.CATEGORIES, JSON.stringify(newCategories));
    pushCatalog(newCategories, menuItems, modifierGroups);
    refreshStorageBytes();
  }, [menuItems, modifierGroups, refreshStorageBytes]);

  const saveModifierGroupFn = useCallback((group: ModifierGroup) => {
    setModifierGroupsState((prev) => {
      const exists = prev.some((g) => g.id === group.id);
      const next = exists ? prev.map((g) => (g.id === group.id ? group : g)) : [...prev, group];
      writeKey(STORAGE_KEYS.MODIFIER_GROUPS, JSON.stringify(next));
      pushState('modifierGroups', next);
      pushCatalog(categories, menuItems, next);
      return next;
    });
    refreshStorageBytes();
  }, [categories, menuItems, refreshStorageBytes]);

  const saveTableFn = useCallback((table: RestaurantTable) => {
    setTablesState((prev) => {
      const exists = prev.some((t) => t.id === table.id);
      const next = exists ? prev.map((t) => (t.id === table.id ? table : t)) : [...prev, table];
      writeKey(STORAGE_KEYS.TABLES, JSON.stringify(next));
      pushTables(next);
      return next;
    });
    refreshStorageBytes();
  }, [refreshStorageBytes]);

  const saveTablesBatchFn = useCallback((newTables: RestaurantTable[]) => {
    setTablesState(newTables);
    writeKey(STORAGE_KEYS.TABLES, JSON.stringify(newTables));
    pushTables(newTables);
    refreshStorageBytes();
  }, [refreshStorageBytes]);

  const saveOrderFn = useCallback(
    (order: Order) => {
      const menuMap = new Map<string, MenuItem>(menuItems.map((m) => [m.id, m]));
      const ruleMap = new Map<string, DiscountRule>(discountRules.map((r) => [r.id, r]));
      const recalculated = recalculateOrderTotals(order, settings, menuMap, ruleMap);
      setOrdersState((prev) => {
        const exists = prev.some((o) => o.id === recalculated.id);
        const next = exists
          ? prev.map((o) => (o.id === recalculated.id ? recalculated : o))
          : [recalculated, ...prev];
        writeKey(STORAGE_KEYS.ORDERS, JSON.stringify(next));
        return next;
      });
      refreshStorageBytes();
      return recalculated;
    },
    [menuItems, discountRules, settings, refreshStorageBytes]
  );

  const createDraftOrderFn = useCallback(
    (
      type: 'dine_in' | 'takeaway',
      tableNumber: number | null,
      guestCount: number,
      customer: Customer | null = null,
      reservationId: string | null = null
    ): Order => {
      const ordNum = `${settings.receiptPrefix}${settings.nextReceiptNumber}`;
      const newOrder: Order = {
        id: `ord-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        orderNumber: ordNum,
        type,
        tableNumber,
        guestCount,
        customerId: customer?.id || null,
        customerName: customer?.name || null,
        operatorId: activeOperator.id,
        operatorName: activeOperator.name,
        shiftId: currentShift?.id || null,
        serviceStatus: 'draft',
        paymentStatus: 'unpaid',
        openedAt: new Date().toISOString(),
        sentAt: null,
        closedAt: null,
        lines: [],
        prepNote: '',
        internalNote: '',
        orderDiscounts: [],
        subtotalCents: 0,
        lineDiscountCents: 0,
        compCents: 0,
        happyHourCents: 0,
        orderDiscountCents: 0,
        discountCents: 0,
        serviceChargeCents: 0,
        taxCents: 0,
        totalDueCents: 0,
        amountPaidCents: 0,
        refundedAmountCents: 0,
        payments: [],
        refunds: [],
        timeline: [
          {
            timestamp: new Date().toISOString(),
            description: 'Order created',
            operatorName: activeOperator.name,
          },
        ],
        reservationId,
      };
      saveSettingsFn({
        ...settings,
        nextReceiptNumber: settings.nextReceiptNumber + 1,
      });
      return newOrder;
    },
    [settings, activeOperator, currentShift, saveSettingsFn]
  );

  const openShiftFn = useCallback(
    (openingFloatCents: number, notes: string) => {
      const now = new Date().toISOString();
      const newShift: Shift = {
        id: `shift-${Date.now()}`,
        operatorId: activeOperator.id,
        operatorName: activeOperator.name,
        openedAt: now,
        closedAt: null,
        openingFloatCents,
        status: 'open',
        cashSalesCents: 0,
        cashRefundsCents: 0,
        paidInCents: 0,
        paidOutCents: 0,
        expectedCashCents: openingFloatCents,
        countedCashCents: null,
        varianceCents: null,
        varianceNote: notes || null,
        movements: [],
      };
      setShiftsState((prev) => {
        const next = [newShift, ...prev];
        writeKey(STORAGE_KEYS.SHIFTS, JSON.stringify(next));
        return next;
      });
      refreshStorageBytes();
    },
    [activeOperator, refreshStorageBytes]
  );

  const closeShiftFn = useCallback(
    (countedCashCents: number, closingNotes: string, expectedCashOverride?: number) => {
      if (!currentShift) return;
      const now = new Date().toISOString();
      const expected =
        expectedCashOverride !== undefined
          ? expectedCashOverride
          : currentShift.expectedCashCents;
      const variance = countedCashCents - expected;
      const updatedShift: Shift = {
        ...currentShift,
        status: 'closed',
        closedAt: now,
        expectedCashCents: expected,
        countedCashCents,
        varianceCents: variance,
        varianceNote: closingNotes || currentShift.varianceNote,
      };
      setShiftsState((prev) => {
        const next = prev.map((s) => (s.id === currentShift.id ? updatedShift : s));
        writeKey(STORAGE_KEYS.SHIFTS, JSON.stringify(next));
        pushState('shifts', next);
        return next;
      });
      refreshStorageBytes();
    },
    [currentShift, refreshStorageBytes]
  );

  const addCashMovementFn = useCallback(
    (type: 'paid_in' | 'paid_out', amountCents: number, reason: string) => {
      if (!currentShift) return;
      const now = new Date().toISOString();
      const movement = {
        id: `mov-${Date.now()}`,
        timestamp: now,
        type,
        amountCents,
        reason,
        operatorId: activeOperator.id,
        operatorName: activeOperator.name,
      };
      const nextMovements = [...currentShift.movements, movement];
      const nextPaidIn = currentShift.paidInCents + (type === 'paid_in' ? amountCents : 0);
      const nextPaidOut = currentShift.paidOutCents + (type === 'paid_out' ? amountCents : 0);
      const nextExpected =
        currentShift.openingFloatCents +
        currentShift.cashSalesCents -
        currentShift.cashRefundsCents +
        nextPaidIn -
        nextPaidOut;

      const updatedShift: Shift = {
        ...currentShift,
        movements: nextMovements,
        paidInCents: nextPaidIn,
        paidOutCents: nextPaidOut,
        expectedCashCents: nextExpected,
      };

      setShiftsState((prev) => {
        const next = prev.map((s) => (s.id === currentShift.id ? updatedShift : s));
        writeKey(STORAGE_KEYS.SHIFTS, JSON.stringify(next));
        pushState('shifts', next);
        return next;
      });
      refreshStorageBytes();
    },
    [currentShift, activeOperator, refreshStorageBytes]
  );

  const saveCustomerFn = useCallback((cust: Customer) => {
    setCustomersState((prev) => {
      const exists = prev.some((c) => c.id === cust.id);
      const next = exists ? prev.map((c) => (c.id === cust.id ? cust : c)) : [...prev, cust];
      writeKey(STORAGE_KEYS.CUSTOMERS, JSON.stringify(next));
      pushState('customers', next);
      return next;
    });
    refreshStorageBytes();
  }, [refreshStorageBytes]);

  const saveReservationFn = useCallback((r: Reservation) => {
    setReservationsState((prev) => {
      const exists = prev.some((x) => x.id === r.id);
      const next = exists ? prev.map((x) => (x.id === r.id ? r : x)) : [...prev, r];
      writeKey(STORAGE_KEYS.RESERVATIONS, JSON.stringify(next));
      pushState('reservations', next);
      return next;
    });
    refreshStorageBytes();
  }, [refreshStorageBytes]);

  const saveWaitlistEntryFn = useCallback((w: WaitlistEntry) => {
    setWaitlistState((prev) => {
      const exists = prev.some((x) => x.id === w.id);
      const next = exists ? prev.map((x) => (x.id === w.id ? w : x)) : [...prev, w];
      writeKey(STORAGE_KEYS.WAITLIST, JSON.stringify(next));
      pushState('waitlist', next);
      return next;
    });
    refreshStorageBytes();
  }, [refreshStorageBytes]);

  const saveDiscountRuleFn = useCallback((rule: DiscountRule) => {
    setDiscountRulesState((prev) => {
      const exists = prev.some((x) => x.id === rule.id);
      const next = exists ? prev.map((x) => (x.id === rule.id ? rule : x)) : [...prev, rule];
      writeKey(STORAGE_KEYS.DISCOUNT_RULES, JSON.stringify(next));
      pushState('discountRules', next);
      return next;
    });
    refreshStorageBytes();
  }, [refreshStorageBytes]);

  const deleteDiscountRuleFn = useCallback((id: string) => {
    setDiscountRulesState((prev) => {
      const next = prev.filter((x) => x.id !== id);
      writeKey(STORAGE_KEYS.DISCOUNT_RULES, JSON.stringify(next));
      pushState('discountRules', next);
      return next;
    });
    refreshStorageBytes();
  }, [refreshStorageBytes]);

  const applyStockChangesFn = useCallback(
    (changes: StockChange[]) => {
      if (changes.length === 0) return;
      const nowIso = new Date().toISOString();
      const opName = activeOperator?.name || 'Staff';
      const newLogs: StockLogEntry[] = [];

      setMenuItemsState((prevItems) => {
        const nextItems = prevItems.map((item) => {
          const itemChanges = changes.filter((c) => c.menuItemId === item.id);
          if (itemChanges.length === 0 || !item.trackStock) return item;

          let updated = { ...item };
          for (const c of itemChanges) {
            const prevQty = updated.stockOnHand;
            let nextQty = prevQty;
            let delta = 0;
            if (c.setTo !== undefined) {
              nextQty = Math.max(0, Math.round(c.setTo));
              delta = nextQty - prevQty;
            } else if (c.change !== undefined) {
              nextQty = Math.max(0, prevQty + Math.round(c.change));
              delta = nextQty - prevQty;
            }
            updated.stockOnHand = nextQty;
            newLogs.push({
              id: `slog-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              timestamp: nowIso,
              menuItemId: updated.id,
              itemName: updated.name,
              change: delta,
              balanceAfter: nextQty,
              reason: c.reason,
              note: c.note,
              operatorName: opName,
            });

            if (nextQty === 0) {
              if (updated.available || !updated.autoEightySixed) {
                updated.available = false;
                updated.autoEightySixed = true;
                newLogs.push({
                  id: `slog-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                  timestamp: nowIso,
                  menuItemId: updated.id,
                  itemName: updated.name,
                  change: 0,
                  balanceAfter: 0,
                  reason: 'auto_86',
                  note: 'Sold out: auto-86 at zero',
                  operatorName: opName,
                });
              }
            } else if (nextQty > 0 && updated.autoEightySixed) {
              updated.available = true;
              updated.autoEightySixed = false;
              newLogs.push({
                id: `slog-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                timestamp: nowIso,
                menuItemId: updated.id,
                itemName: updated.name,
                change: 0,
                balanceAfter: nextQty,
                reason: 'back_in_stock',
                note: 'Back in stock',
                operatorName: opName,
              });
            }
          }
          return updated;
        });

        writeKey(STORAGE_KEYS.MENU_ITEMS, JSON.stringify(nextItems));
        pushCatalog(categories, nextItems, modifierGroups);
        return nextItems;
      });

      if (newLogs.length > 0) {
        setStockLogState((prevLog) => {
          const nextLog = [...newLogs.reverse(), ...prevLog];
          writeKey(STORAGE_KEYS.STOCK_LOG, JSON.stringify(nextLog));
          pushState('stockLog', nextLog);
          return nextLog;
        });
      }
      refreshStorageBytes();
    },
    [activeOperator, refreshStorageBytes]
  );

  const bumpLinesFn = useCallback(
    (orderId: string, lineIds: string[]) => {
      const nowIso = new Date().toISOString();
      const idSet = new Set(lineIds);
      let becameReady: Order | null = null;

      setOrdersState((prev) => {
        const next = prev.map((o) => {
          if (o.id !== orderId) return o;
          const nextLines = o.lines.map((l) =>
            idSet.has(l.id) ? { ...l, bumpedAt: nowIso } : l
          );
          const sentNonVoided = nextLines.filter((l) => l.sent && !l.voided);
          const allBumped = sentNonVoided.length > 0 && sentNonVoided.every((l) => l.bumpedAt !== null);
          const anyBumped = sentNonVoided.some((l) => l.bumpedAt !== null);
          let nextStatus = o.serviceStatus;
          const nextTimeline = [...o.timeline];

          if (allBumped && (o.serviceStatus === 'sent' || o.serviceStatus === 'preparing')) {
            nextStatus = 'ready';
            nextTimeline.push({
              timestamp: nowIso,
              description: 'Kitchen marked all items ready',
              operatorName: activeOperator?.name || 'Kitchen',
            });
          } else if (anyBumped && o.serviceStatus === 'sent') {
            nextStatus = 'preparing';
            nextTimeline.push({
              timestamp: nowIso,
              description: 'Kitchen started preparation',
              operatorName: activeOperator?.name || 'Kitchen',
            });
          }

          const updated = { ...o, lines: nextLines, serviceStatus: nextStatus, timeline: nextTimeline };
          if (nextStatus === 'ready' && o.serviceStatus !== 'ready') {
            becameReady = updated;
          }
          return updated;
        });
        writeKey(STORAGE_KEYS.ORDERS, JSON.stringify(next));
        return next;
      });

      refreshStorageBytes();
      return becameReady as Order | null;
    },
    [activeOperator, refreshStorageBytes]
  );

  const unbumpLinesFn = useCallback(
    (orderId: string, lineIds: string[]) => {
      const idSet = new Set(lineIds);
      setOrdersState((prev) => {
        const next = prev.map((o) => {
          if (o.id !== orderId) return o;
          const nextLines = o.lines.map((l) =>
            idSet.has(l.id) ? { ...l, bumpedAt: null } : l
          );
          const nextStatus = o.serviceStatus === 'ready' ? 'preparing' : o.serviceStatus;
          return { ...o, lines: nextLines, serviceStatus: nextStatus };
        });
        writeKey(STORAGE_KEYS.ORDERS, JSON.stringify(next));
        return next;
      });
      refreshStorageBytes();
    },
    [refreshStorageBytes]
  );

  const exportCSVFn = useCallback(
    (type: 'orders' | 'history' | 'payments' | 'shifts' | 'menu' | 'customers') => {
      if (type === 'orders') exportOrdersCSV(orders);
      else if (type === 'history')
        exportOrdersCSV(
          orderHistory,
          `counter_pos_history_14d_${new Date().toISOString().split('T')[0]}.csv`
        );
      else if (type === 'payments') exportPaymentsCSV(orders);
      else if (type === 'shifts') exportShiftsCSV(shifts);
      else if (type === 'menu') exportMenuCSV(menuItems, categories);
      else if (type === 'customers') exportCustomersCSV(customers);
    },
    [orders, orderHistory, shifts, menuItems, categories, customers]
  );

  const resetAllDataFn = useCallback(() => {
    const seed = buildSeed(new Date());
    writeSeedToStorage(seed);
    setSettingsState(seed.settings);
    setOperatorsState(seed.operators);
    setActiveOperatorIdState(seed.operators[0].id);
    setCategoriesState(seed.categories);
    setModifierGroupsState(seed.modifierGroups);
    setMenuItemsState(seed.menuItems);
    setTablesState(seed.tables);
    setCustomersState(seed.customers);
    setShiftsState(seed.shifts);
    setOrdersState(seed.orders);
    setOrderHistoryState(seed.orderHistory);
    setReservationsState(seed.reservations);
    setWaitlistState(seed.waitlist);
    setDiscountRulesState(seed.discountRules);
    setStockLogState(seed.stockLog);
    setCurrentRegisterOrderIdState(seed.currentRegisterOrderId);
    refreshStorageBytes();
    return seed;
  }, [refreshStorageBytes]);

  return {
    settings,
    operators,
    activeOperator,
    menuItems,
    categories,
    modifierGroups,
    tables,
    customers,
    shifts,
    orders,
    orderHistory,
    reservations,
    waitlist,
    discountRules,
    stockLog,
    currentShift,
    currentRegisterOrderId,
    storageBytesUsed,
    saveSettings: saveSettingsFn,
    saveOperators: saveOperatorsFn,
    setActiveOperatorId: setActiveOperatorIdFn,
    setCurrentRegisterOrderId: setCurrentRegisterOrderIdFn,
    saveMenuItem: saveMenuItemFn,
    saveCategory: saveCategoryFn,
    saveCategoriesBatch: saveCategoriesBatchFn,
    saveModifierGroup: saveModifierGroupFn,
    saveTable: saveTableFn,
    saveTablesBatch: saveTablesBatchFn,
    saveOrder: saveOrderFn,
    createDraftOrder: createDraftOrderFn,
    openShift: openShiftFn,
    closeShift: closeShiftFn,
    addCashMovement: addCashMovementFn,
    saveCustomer: saveCustomerFn,
    saveReservation: saveReservationFn,
    saveWaitlistEntry: saveWaitlistEntryFn,
    saveDiscountRule: saveDiscountRuleFn,
    deleteDiscountRule: deleteDiscountRuleFn,
    applyStockChanges: applyStockChangesFn,
    bumpLines: bumpLinesFn,
    unbumpLines: unbumpLinesFn,
    exportCSV: exportCSVFn,
    resetAllData: resetAllDataFn,
    hydrateFromCloud: useCallback(async () => {
      const snap = await fetchCloudSnapshot();
      if (!snap) return;
      const { settingsRes, stateRes, menuRes, tablesRes, ordersRes } = snap;
      if (settingsRes) {
        const merged: RestaurantSettings = {
          ...settings,
          ...(settingsRes.ui_settings || {}),
          name: settingsRes.name || settings.name,
          restaurantName: settingsRes.name || settings.restaurantName,
          address: settingsRes.address ?? settings.address,
          phone: settingsRes.phone ?? settings.phone,
          receiptTaxId: settingsRes.gstin ?? settings.receiptTaxId,
          upiId: settingsRes.upi_id ?? settings.upiId,
          paperWidth: settingsRes.paper_width ?? settings.paperWidth,
          taxRatePercent: settingsRes.default_gst_rate ?? settings.taxRatePercent,
        };
        setSettingsState(merged);
        writeKey(STORAGE_KEYS.SETTINGS, JSON.stringify(merged));
      }
      if (menuRes && Array.isArray(menuRes.categories) && menuRes.categories.length > 0) {
        const cloudCats: Category[] = menuRes.categories.map((c: any, idx: number) => ({
          id: c.id,
          name: c.name,
          sortOrder: c.sort ?? idx,
          visible: true,
        }));
        setCategoriesState(cloudCats);
        writeKey(STORAGE_KEYS.CATEGORIES, JSON.stringify(cloudCats));
      }
      if (menuRes && Array.isArray(menuRes.items) && menuRes.items.length > 0) {
        const cloudItems: MenuItem[] = menuRes.items.map((item: any) => ({
          id: item.id,
          code: item.shortcode || String(item.name || 'ITM').slice(0, 3).toUpperCase(),
          name: item.name,
          category: item.category_id,
          description: '',
          priceCents: Math.round((Number(item.price) || 0) * 100),
          taxCategory: item.tax_rate === 0 ? 'exempt' : 'standard',
          taxRatePercent: item.tax_rate ?? settings.taxRatePercent ?? 5,
          isVeg: item.is_veg !== false,
          station: 'grill',
          available: item.available !== false,
          archived: false,
          ingredientsAllergens: '',
          modifierGroupIds: [],
          trackStock: false,
          stockOnHand: 50,
          lowStockAt: 5,
          image: item.image_url || undefined,
        }));
        setMenuItemsState(cloudItems);
        writeKey(STORAGE_KEYS.MENU_ITEMS, JSON.stringify(cloudItems));
      }
      if (Array.isArray(tablesRes) && tablesRes.length > 0) {
        setTablesState((prev) => {
          const prevByNum = new Map(prev.map((t) => [t.number, t]));
          const cloudTables: RestaurantTable[] = tablesRes.map((t: any, idx: number) => {
            const parsedNum = Number(String(t.label || '').replace(/[^\d]/g, '')) || idx + 1;
            const prevMatch = prevByNum.get(parsedNum);
            return {
              id: t.id,
              number: parsedNum,
              capacity: Number(t.seats) > 0 ? Math.round(Number(t.seats)) : 4,
              area: t.section === 'Patio' ? 'Patio' : 'Dining room',
              shape: prevMatch?.shape || 'square',
              status: prevMatch?.status || 'available',
              currentOrderId: prevMatch?.currentOrderId ?? null,
              currentGuestCount: prevMatch?.currentGuestCount ?? null,
              seatedAt: prevMatch?.seatedAt ?? null,
            };
          });
          const normalized = normalizeTables(cloudTables);
          writeKey(STORAGE_KEYS.TABLES, JSON.stringify(normalized));
          return normalized;
        });
      }
      if (Array.isArray(stateRes.operators)) {
        setOperatorsState(stateRes.operators);
        writeKey(STORAGE_KEYS.OPERATORS, JSON.stringify(stateRes.operators));
      }
      if (Array.isArray(stateRes.modifierGroups)) {
        setModifierGroupsState(stateRes.modifierGroups);
        writeKey(STORAGE_KEYS.MODIFIER_GROUPS, JSON.stringify(stateRes.modifierGroups));
      }
      if (Array.isArray(stateRes.customers)) {
        setCustomersState(stateRes.customers);
        writeKey(STORAGE_KEYS.CUSTOMERS, JSON.stringify(stateRes.customers));
      }
      if (Array.isArray(stateRes.shifts)) {
        setShiftsState(stateRes.shifts);
        writeKey(STORAGE_KEYS.SHIFTS, JSON.stringify(stateRes.shifts));
      }
      if (Array.isArray(stateRes.reservations)) {
        setReservationsState(stateRes.reservations);
        writeKey(STORAGE_KEYS.RESERVATIONS, JSON.stringify(stateRes.reservations));
      }
      if (Array.isArray(stateRes.waitlist)) {
        setWaitlistState(stateRes.waitlist);
        writeKey(STORAGE_KEYS.WAITLIST, JSON.stringify(stateRes.waitlist));
      }
      if (Array.isArray(stateRes.discountRules)) {
        setDiscountRulesState(stateRes.discountRules);
        writeKey(STORAGE_KEYS.DISCOUNT_RULES, JSON.stringify(stateRes.discountRules));
      }
      if (Array.isArray(stateRes.stockLog)) {
        setStockLogState(stateRes.stockLog);
        writeKey(STORAGE_KEYS.STOCK_LOG, JSON.stringify(stateRes.stockLog));
      }
      if (Array.isArray(ordersRes) && ordersRes.length > 0) {
        const activeCloud = ordersRes
          .filter((o: any) => o.status === 'RUNNING' || o.status === 'BILLED')
          .map((o: any) => mapBackendOrderToPosOrder(o));
        if (activeCloud.length > 0) {
          setOrdersState((prev) => {
            const existingIds = new Set(prev.map((x) => x.id));
            const additions = activeCloud.filter((x: Order) => !existingIds.has(x.id));
            if (additions.length === 0) return prev;
            const merged = [...additions, ...prev];
            writeKey(STORAGE_KEYS.ORDERS, JSON.stringify(merged));
            return merged;
          });
        }
      }
      refreshStorageBytes();
    }, [settings, refreshStorageBytes]),
  };
}
