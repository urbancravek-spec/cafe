import { useEffect, useMemo, useRef, useState } from 'react';
import { Ban, Bell, BellOff, ChefHat, ListOrdered, Moon, Sun, Undo2, X } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  isSoundAlertsEnabled,
  playKotAlert,
  requestPushNotificationPermission,
  sendPushNotification,
  setSoundAlertsEnabled,
} from '../../lib/alerts';
import {
  MenuItem,
  ModifierGroup,
  Order,
  RestaurantSettings,
  Station,
} from '../../types';
import { useNow } from '../../hooks/useNow';
import { allDayCounts, buildTickets, KdsTicket, ticketState } from '../../lib/kds';
import { STATIONS, stationLabel, stationMeta } from '../../lib/stations';
import { formatElapsed } from '../../lib/time';
import { Modal } from '../Modal';
import { KdsTicketCard } from './KdsTicketCard';

interface KitchenViewProps {
  orders: Order[];
  menuItems: MenuItem[];
  modifierGroups: ModifierGroup[];
  settings: RestaurantSettings;
  onBumpLines: (orderId: string, lineIds: string[]) => void;
  onUnbumpLines: (orderId: string, lineIds: string[]) => void;
  onShowToast: (msg: string, type?: 'info' | 'success' | 'warning' | 'error') => void;
  onToggleItemStock?: (item: MenuItem, available: boolean) => void;
  onNavigateRegister: () => void;
}

export function KitchenView({
  orders,
  menuItems,
  modifierGroups,
  settings,
  onBumpLines,
  onUnbumpLines,
  onShowToast,
  onToggleItemStock,
  onNavigateRegister,
}: KitchenViewProps) {
  const now = useNow(1000);
  const shouldReduceMotion = useReducedMotion();
  const [stationFilter, setStationFilter] = useState<'all' | Station>('all');
  const [allDayDrawerOpen, setAllDayDrawerOpen] = useState(false);
  const [recallOpen, setRecallOpen] = useState(false);
  const [stockModalOpen, setStockModalOpen] = useState(false);
  const [darkKds, setDarkKds] = useState(false);
  const [soundOn, setSoundOn] = useState(() => isSoundAlertsEnabled());
  const seenTicketIdsRef = useRef<Set<string> | null>(null);

  const modGroupMap = useMemo(
    () => new Map(modifierGroups.map((g) => [g.id, { minRequired: g.minRequired }])),
    [modifierGroups]
  );

  const { activeTickets, recallTickets } = useMemo(
    () => buildTickets(orders, menuItems),
    [orders, menuItems]
  );

  // Play kitchen bell & browser push notification whenever a new KOT ticket arrives
  useEffect(() => {
    const currentIds = new Set(activeTickets.map((t) => t.id));
    if (seenTicketIdsRef.current === null) {
      seenTicketIdsRef.current = currentIds;
      return;
    }
    const brandNew = activeTickets.filter((t) => !seenTicketIdsRef.current!.has(t.id));
    seenTicketIdsRef.current = currentIds;
    if (brandNew.length > 0 && soundOn) {
      playKotAlert();
      const t = brandNew[0];
      const dest = t.tableNumber ? `Table T${t.tableNumber}` : t.orderNumber;
      sendPushNotification(
        `New KOT · ${dest}`,
        t.lines.map((l) => `${l.quantity}× ${l.nameSnapshot}`).join(', '),
        `kot-${t.id}`
      );
    }
  }, [activeTickets, soundOn]);

  const countsByStation = useMemo(() => {
    const map: Record<Station, number> = { grill: 0, fry: 0, cold: 0, bar: 0, pastry: 0 };
    for (const t of activeTickets) {
      map[t.station] = (map[t.station] || 0) + 1;
    }
    return map;
  }, [activeTickets]);

  const filteredTickets = useMemo(() => {
    if (stationFilter === 'all') return activeTickets;
    return activeTickets.filter((t) => t.station === stationFilter);
  }, [activeTickets, stationFilter]);

  const allDay = useMemo(
    () => allDayCounts(filteredTickets, modGroupMap),
    [filteredTickets, modGroupMap]
  );

  const summary = useMemo(() => {
    let onTime = 0;
    let watch = 0;
    let late = 0;
    let maxMs = 0;
    for (const t of filteredTickets) {
      const st = ticketState(t, now, settings);
      if (st === 'on_time') onTime++;
      else if (st === 'watch') watch++;
      else late++;
      const ms = Math.max(0, now.getTime() - new Date(t.sentAt).getTime());
      if (ms > maxMs) maxMs = ms;
    }
    return {
      total: filteredTickets.length,
      onTime,
      watch,
      late,
      longestWait: filteredTickets.length > 0 ? formatElapsed(maxMs) : '00:00',
    };
  }, [filteredTickets, now, settings]);

  const handleToggleLine = (orderId: string, lineId: string, currentlyBumped: boolean) => {
    if (currentlyBumped) {
      onUnbumpLines(orderId, [lineId]);
    } else {
      onBumpLines(orderId, [lineId]);
    }
  };

  const handleBumpTicket = (ticket: KdsTicket) => {
    const unbumpedIds = ticket.lines
      .filter((l) => !l.voided && l.bumpedAt === null)
      .map((l) => l.id);
    if (unbumpedIds.length > 0) {
      onBumpLines(ticket.orderId, unbumpedIds);
    }
  };

  const handleRecallTicket = (ticket: KdsTicket) => {
    const bumpedIds = ticket.lines
      .filter((l) => !l.voided && l.bumpedAt !== null)
      .map((l) => l.id);
    if (bumpedIds.length > 0) {
      onUnbumpLines(ticket.orderId, bumpedIds);
      onShowToast(
        `Recalled ${ticket.orderNumber} to ${stationLabel(ticket.station)}.`,
        'info'
      );
      if (recallTickets.length <= 1) {
        setRecallOpen(false);
      }
    }
  };

  return (
    <div className={`flex-1 flex flex-col p-4 lg:p-6 max-w-[1440px] w-full mx-auto overflow-y-auto transition-colors ${darkKds ? 'bg-[#121212] text-[#F5EFE6]' : ''}`}>
      {/* Header */}
      <div className={`pb-4 border-b flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${darkKds ? 'border-[#2E2A27]' : 'border-[#E3D5BE]'}`}>
        <div>
          <h1
            id="view-title"
            tabIndex={-1}
            className={`font-serif font-semibold text-[24px] leading-tight focus:outline-none ${darkKds ? 'text-[#FAF6EE]' : 'text-[#2B1B12]'}`}
          >
            Kitchen display
          </h1>
          <p className={`mt-1 text-[13px] ${darkKds ? 'text-[#B8ADA1]' : 'text-[#6B584C]'}`}>
            Tickets from the register, by station. Tap an item when it is up; bump the ticket when it is done.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={async () => {
              const next = !soundOn;
              setSoundOn(next);
              setSoundAlertsEnabled(next);
              if (next) {
                await requestPushNotificationPermission();
                playKotAlert(true);
              }
            }}
            className={`h-11 px-3 rounded-lg border text-[13px] font-semibold flex items-center gap-1.5 cursor-pointer ${
              soundOn
                ? 'bg-[#EAF5EE] border-[#256044]/35 text-[#256044]'
                : darkKds
                ? 'bg-[#1E1C1A] border-[#38332E] text-[#B8ADA1]'
                : 'bg-white border-[#E3D5BE] text-[#6B584C]'
            }`}
            title={soundOn ? 'KOT bell & notifications ON' : 'KOT bell muted'}
          >
            {soundOn ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
            <span>{soundOn ? 'Bell On' : 'Muted'}</span>
          </button>

          <button
            type="button"
            onClick={() => setDarkKds((d) => !d)}
            className={`h-11 px-3 rounded-lg border text-[13px] font-semibold flex items-center gap-1.5 ${
              darkKds ? 'bg-[#1E1C1A] border-[#38332E] text-[#D4AF63]' : 'bg-white border-[#E3D5BE] text-[#2B1B12]'
            }`}
            title="Toggle KDS dark/light mode"
          >
            {darkKds ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            <span>{darkKds ? 'Light' : 'Dark'}</span>
          </button>

          {onToggleItemStock && (
            <button
              type="button"
              onClick={() => setStockModalOpen(true)}
              className="h-11 px-3.5 rounded-lg border border-[#AD3030]/50 bg-[#AD3030]/15 text-[#FCA5A5] hover:bg-[#AD3030]/25 text-[13px] font-semibold flex items-center gap-1.5"
            >
              <Ban className="w-4 h-4" />
              <span>Out of Stock (86)</span>
            </button>
          )}
          <button
            type="button"
            aria-pressed={allDayDrawerOpen}
            onClick={() => setAllDayDrawerOpen((v) => !v)}
            className={`xl:hidden h-11 px-3.5 rounded-lg border text-[13px] font-semibold flex items-center gap-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6E1414] focus-visible:ring-offset-2 ${
              allDayDrawerOpen
                ? 'bg-[#FDF4E7] border-[#6E1414] text-[#6E1414]'
                : 'bg-[#FFFFFF] border-[#E3D5BE] text-[#2B1B12] hover:bg-[#FAF6EE]'
            }`}
          >
            <ListOrdered className="w-4 h-4" />
            <span>All day</span>
          </button>

          <button
            type="button"
            disabled={recallTickets.length === 0}
            title={
              recallTickets.length === 0
                ? 'Nothing bumped in the last 30 minutes'
                : 'Recall recently bumped ticket'
            }
            onClick={() => setRecallOpen(true)}
            className="h-11 px-4 rounded-lg border border-[#E3D5BE] bg-[#FFFFFF] text-[13px] font-semibold text-[#2B1B12] hover:bg-[#FAF6EE] disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6E1414] focus-visible:ring-offset-2"
          >
            <Undo2 className="w-4 h-4" />
            <span>Recall</span>
            {recallTickets.length > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-[#FAF6EE] text-[11px] tabular-nums">
                {recallTickets.length}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Station Filter */}
      <div className="mt-4 flex items-center gap-2 overflow-x-auto pb-1 shrink-0">
        <button
          type="button"
          aria-pressed={stationFilter === 'all'}
          onClick={() => setStationFilter('all')}
          className={`h-11 px-3.5 rounded-lg border text-[13px] font-semibold shrink-0 flex items-center gap-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6E1414] focus-visible:ring-offset-2 ${
            stationFilter === 'all'
              ? 'bg-[#2B1B12] border-[#2B1B12] text-white'
              : 'bg-[#FFFFFF] border-[#E3D5BE] text-[#2B1B12] hover:bg-[#FAF6EE]'
          }`}
        >
          <span>All</span>
          <span className="tabular-nums opacity-80">{activeTickets.length}</span>
        </button>

        {STATIONS.map((s) => {
          const Icon = s.icon;
          const active = stationFilter === s.id;
          return (
            <button
              key={s.id}
              type="button"
              aria-pressed={active}
              onClick={() => setStationFilter(s.id)}
              className={`h-11 px-3.5 rounded-lg border text-[13px] font-semibold shrink-0 flex items-center gap-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6E1414] focus-visible:ring-offset-2 ${
                active
                  ? 'bg-[#2B1B12] border-[#2B1B12] text-white'
                  : 'bg-[#FFFFFF] border-[#E3D5BE] text-[#2B1B12] hover:bg-[#FAF6EE]'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{s.label}</span>
              <span className="tabular-nums opacity-80">{countsByStation[s.id]}</span>
            </button>
          );
        })}
      </div>

      {/* 5-up Summary Strip */}
      <div className="mt-4 grid grid-cols-2 sm:grid-cols-5 gap-3 shrink-0">
        <div className="bg-[#FFFFFF] border border-[#E3D5BE] rounded-[10px] p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[#6B584C]">
            Active tickets
          </div>
          <div className="mt-1 font-sans font-bold text-[22px] text-[#2B1B12] tabular-nums">
            {summary.total}
          </div>
        </div>
        <div className="bg-[#FFFFFF] border border-[#E3D5BE] rounded-[10px] p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[#6B584C]">
            On time
          </div>
          <div className="mt-1 font-sans font-bold text-[22px] text-[#256044] tabular-nums">
            {summary.onTime}
          </div>
        </div>
        <div className="bg-[#FFFFFF] border border-[#E3D5BE] rounded-[10px] p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[#6B584C]">
            Watch
          </div>
          <div className="mt-1 font-sans font-bold text-[22px] text-[#825400] tabular-nums">
            {summary.watch}
          </div>
        </div>
        <div className="bg-[#FFFFFF] border border-[#E3D5BE] rounded-[10px] p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[#6B584C]">
            Late
          </div>
          <div className="mt-1 font-sans font-bold text-[22px] text-[#AD3030] tabular-nums">
            {summary.late}
          </div>
        </div>
        <div className="col-span-2 sm:col-span-1 bg-[#FFFFFF] border border-[#E3D5BE] rounded-[10px] p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[#6B584C]">
            Longest wait
          </div>
          <div className="mt-1 font-sans font-bold text-[22px] text-[#2B1B12] tabular-nums">
            {summary.longestWait}
          </div>
        </div>
      </div>

      {/* Collapsible All-day strip below 1280 */}
      {allDayDrawerOpen && (
        <div className="xl:hidden mt-4 bg-[#FFFFFF] border border-[#E3D5BE] rounded-[10px] p-3">
          <div className="text-[13px] font-semibold text-[#2B1B12] mb-2">All day</div>
          {allDay.length === 0 ? (
            <p className="text-[13px] text-[#6B584C]">Nothing waiting.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {allDay.map((row) => (
                <span
                  key={row.key}
                  className="px-2.5 py-1 rounded-md bg-[#FAF6EE] border border-[#E3D5BE] text-[13px] font-medium text-[#2B1B12] tabular-nums"
                >
                  {row.count} × {row.name}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main area: Grid + Sticky All-day rail */}
      <div className="mt-4 flex items-start gap-5">
        <div className="flex-1 min-w-0">
          {filteredTickets.length === 0 ? (
            <div className="bg-[#FFFFFF] border border-dashed border-[#E3D5BE] rounded-[10px] p-12 text-center flex flex-col items-center">
              <ChefHat className="w-8 h-8 text-[#6B584C]" />
              <h2 className="mt-3 font-serif font-semibold text-[20px] text-[#2B1B12]">
                All caught up
              </h2>
              <p className="mt-1 text-[14px] text-[#6B584C] max-w-sm">
                New tickets appear here the moment a server sends an order.
              </p>
              <button
                type="button"
                onClick={onNavigateRegister}
                className="mt-5 h-11 px-5 rounded-lg border border-[#2B1B12] bg-[#FFFFFF] text-[14px] font-semibold text-[#2B1B12] hover:bg-[#FAF6EE] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6E1414] focus-visible:ring-offset-2"
              >
                Go to the register
              </button>
            </div>
          ) : (
            <div className="columns-1 md:columns-2 xl:columns-3 gap-4">
              <AnimatePresence initial={false}>
                {filteredTickets.map((ticket) => (
                  <motion.div
                    key={ticket.id}
                    className="inline-block w-full align-top break-inside-avoid mb-4"
                    layout={!shouldReduceMotion}
                    initial={shouldReduceMotion ? false : { opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={
                      shouldReduceMotion
                        ? { opacity: 0 }
                        : { opacity: 0, scale: 0.98, transition: { duration: 0.18 } }
                    }
                    transition={{ duration: shouldReduceMotion ? 0 : 0.2 }}
                  >
                    <KdsTicketCard
                      ticket={ticket}
                      now={now}
                      settings={settings}
                      showStationChip={stationFilter === 'all'}
                      onToggleLine={handleToggleLine}
                      onBumpTicket={handleBumpTicket}
                    />
                  </motion.div>
                ))}
              </AnimatePresence>
            </div>
          )}
        </div>

        {/* Sticky All-day rail >=1280 */}
        <aside className="hidden xl:block w-[280px] shrink-0 sticky top-0 bg-[#FFFFFF] border border-[#E3D5BE] rounded-[10px] p-4">
          <h2 className="font-sans font-semibold text-[15px] text-[#2B1B12] pb-3 border-b border-[#E3D5BE]">
            All day
          </h2>
          {allDay.length === 0 ? (
            <p className="py-4 text-[13px] text-[#6B584C]">Nothing waiting.</p>
          ) : (
            <ul className="divide-y divide-[#E3D5BE]">
              {allDay.map((row) => {
                const SIcon = stationMeta(row.station).icon;
                return (
                  <li key={row.key} className="min-h-[44px] py-2 flex items-center gap-2">
                    <span className="w-10 font-sans font-bold text-[18px] text-[#2B1B12] tabular-nums shrink-0">
                      {row.count}
                    </span>
                    <span className="flex-1 text-[13px] font-medium text-[#2B1B12] leading-snug">
                      {row.name}
                    </span>
                    <SIcon className="w-3.5 h-3.5 text-[#6B584C] shrink-0" />
                  </li>
                );
              })}
            </ul>
          )}
        </aside>
      </div>

      {/* Recall Modal */}
      <Modal
        open={recallOpen}
        onClose={() => setRecallOpen(false)}
        titleId="kds-recall-title"
        maxWidthClass="max-w-[380px]"
      >
        <div className="p-4 border-b border-[#E3D5BE] flex items-center justify-between">
          <h2 id="kds-recall-title" className="font-serif font-semibold text-[18px] text-[#2B1B12]">
            Recently bumped
          </h2>
          <button
            type="button"
            onClick={() => setRecallOpen(false)}
            aria-label="Close recall"
            className="w-11 h-11 -mr-2 rounded-lg flex items-center justify-center text-[#6B584C] hover:bg-[#FAF6EE] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6E1414]"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="p-4 overflow-y-auto divide-y divide-[#E3D5BE]">
          {recallTickets.length === 0 ? (
            <p className="py-4 text-[13px] text-[#6B584C]">Nothing bumped in the last 30 minutes.</p>
          ) : (
            recallTickets.map((t) => {
              const minsAgo = t.latestBumpedAt
                ? Math.max(1, Math.round((now.getTime() - new Date(t.latestBumpedAt).getTime()) / 60000))
                : 1;
              return (
                <div key={t.id} className="py-3 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[14px] font-semibold text-[#2B1B12]">
                      {t.orderNumber} · {t.tableNumber ? `T${t.tableNumber}` : 'Takeaway'}
                    </div>
                    <div className="text-[12px] text-[#6B584C]">
                      {stationLabel(t.station)} · Bumped {minsAgo} min ago
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRecallTicket(t)}
                    className="h-11 px-3.5 rounded-lg border border-[#E3D5BE] bg-[#FFFFFF] text-[13px] font-semibold text-[#2B1B12] hover:bg-[#FAF6EE] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6E1414]"
                  >
                    Recall
                  </button>
                </div>
              );
            })
          )}
        </div>
      </Modal>

      {/* Quick Out-of-Stock (86) Modal */}
      {onToggleItemStock && (
        <Modal
          open={stockModalOpen}
          onClose={() => setStockModalOpen(false)}
          titleId="kds-stock-title"
          maxWidthClass="max-w-lg"
        >
          <div className="p-4 border-b border-[#E3D5BE] flex items-center justify-between">
            <h2 id="kds-stock-title" className="font-serif font-semibold text-[18px] text-[#2B1B12]">
              Quick Out-of-Stock (86) Toggle
            </h2>
            <button
              type="button"
              onClick={() => setStockModalOpen(false)}
              aria-label="Close out of stock modal"
              className="w-10 h-10 -mr-2 rounded-lg flex items-center justify-center text-[#6B584C] hover:bg-[#FAF6EE]"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          <div className="p-4 max-h-[65vh] overflow-y-auto divide-y divide-[#E3D5BE]">
            {menuItems.filter((m) => !m.archived).length === 0 ? (
              <p className="py-4 text-[13px] text-[#6B584C]">No menu items available yet.</p>
            ) : (
              menuItems
                .filter((m) => !m.archived)
                .map((m) => (
                  <div key={m.id} className="py-2.5 flex items-center justify-between gap-3">
                    <div>
                      <div className="text-[14px] font-semibold text-[#2B1B12]">{m.name}</div>
                      <div className="text-[12px] text-[#6B584C]">{m.code}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onToggleItemStock(m, !m.available)}
                      className={`h-10 px-3.5 rounded-lg text-[12px] font-bold transition-colors ${
                        m.available
                          ? 'bg-[#EAF5EE] text-[#256044] border border-[#256044]/30 hover:bg-[#FDECEC] hover:text-[#AD3030]'
                          : 'bg-[#FDECEC] text-[#AD3030] border border-[#AD3030]/40'
                      }`}
                    >
                      {m.available ? 'In Stock — Tap to 86' : 'OUT OF STOCK'}
                    </button>
                  </div>
                ))
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
