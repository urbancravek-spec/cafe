import {
  DiscountRule,
  MenuItem,
  Order,
  OrderDiscount,
  OrderLine,
  PaymentStatus,
  RestaurantSettings,
} from '../types';

export function formatCents(cents: number): string {
  const isNegative = cents < 0;
  const absDollars = Math.abs(Math.round(cents)) / 100;
  const formatted = `₹${absDollars.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
  return isNegative ? `-${formatted}` : formatted;
}

export function formatDollarsWhole(cents: number): string {
  const roundedDollars = Math.round(cents / 100);
  return `₹${roundedDollars.toLocaleString('en-IN')}`;
}

export function computeLineDiscountCents(line: OrderLine): number {
  if (line.voided) return 0;
  const lineTotal = line.unitPriceCentsSnapshot * line.quantity;
  if (line.lineDiscountType === 'comp') {
    return lineTotal;
  }
  if (line.lineDiscountType === 'none' || !line.lineDiscountKind) {
    return 0;
  }
  if (line.lineDiscountKind === 'percent') {
    return Math.round((lineTotal * line.lineDiscountValue) / 100);
  }
  return Math.min(lineTotal, line.lineDiscountValue * line.quantity);
}

export function recalculateOrderTotals(
  order: Order,
  settings: RestaurantSettings,
  menuItemsMap: Map<string, MenuItem>,
  discountRulesMap?: Map<string, DiscountRule>
): Order {
  let subtotalCents = 0;
  let compCents = 0;
  let happyHourCents = 0;
  let lineDiscountCents = 0;

  const updatedLines = order.lines.map((line) => {
    const lineTotalCents = line.unitPriceCentsSnapshot * line.quantity;
    if (line.voided) {
      return {
        ...line,
        lineTotalCents,
        lineDiscountCents: 0,
      };
    }
    const ld = computeLineDiscountCents({ ...line, lineTotalCents });
    subtotalCents += lineTotalCents;
    if (line.lineDiscountType === 'comp') {
      compCents += ld;
    } else if (line.lineDiscountType === 'happy_hour') {
      happyHourCents += ld;
      lineDiscountCents += ld;
    } else if (line.lineDiscountType === 'item') {
      lineDiscountCents += ld;
    }
    return {
      ...line,
      lineTotalCents,
      lineDiscountCents: ld,
    };
  });

  const afterLines = Math.max(0, subtotalCents - compCents - lineDiscountCents);
  let remaining = afterLines;

  const sortedDiscounts = [...(order.orderDiscounts || [])].sort((a, b) =>
    a.appliedAt.localeCompare(b.appliedAt)
  );

  let orderDiscountCents = 0;
  const updatedOrderDiscounts: OrderDiscount[] = sortedDiscounts.map((od) => {
    const rule = od.ruleId && discountRulesMap ? discountRulesMap.get(od.ruleId) : undefined;
    const minSubtotal = rule ? rule.minSubtotalCents : 0;
    if (od.source === 'coupon' && minSubtotal > afterLines) {
      return {
        ...od,
        amountCents: 0,
        note: `Needs ${formatCents(minSubtotal)} before discounts`,
      };
    }
    const amt =
      od.kind === 'percent'
        ? Math.round((remaining * od.value) / 100)
        : Math.min(remaining, od.value);
    remaining = Math.max(0, remaining - amt);
    orderDiscountCents += amt;
    return {
      ...od,
      amountCents: amt,
      note: null,
    };
  });

  const discountCents = compCents + lineDiscountCents + orderDiscountCents;
  const discountedSubtotal = Math.max(0, subtotalCents - discountCents);

  const serviceChargeCents =
    settings.serviceChargeEnabled && order.type === 'dine_in'
      ? Math.round((discountedSubtotal * settings.serviceChargePercent) / 100)
      : 0;

  const ratio = afterLines > 0 ? Math.max(0, afterLines - orderDiscountCents) / afterLines : 1;
  let taxCents = 0;
  for (const line of updatedLines) {
    if (line.voided) continue;
    const item = menuItemsMap.get(line.menuItemId);
    if (item && item.taxCategory === 'exempt') continue;
    const rate = line.taxRatePercentSnapshot ?? item?.taxRatePercent ?? settings.taxRatePercent;
    const net = Math.max(0, line.lineTotalCents - line.lineDiscountCents) * ratio;
    taxCents += Math.round((net * rate) / 100);
  }

  const totalDueCents = discountedSubtotal + serviceChargeCents + taxCents;

  const amountPaidCents = order.payments.reduce((sum, p) => sum + p.amountCents, 0);
  const refundedAmountCents = order.refunds.reduce((sum, r) => sum + r.amountCents, 0);
  const netPaid = amountPaidCents - refundedAmountCents;

  let paymentStatus: PaymentStatus = 'unpaid';
  if (refundedAmountCents > 0) {
    paymentStatus = netPaid <= 0 ? 'refunded' : 'partially_refunded';
  } else if (amountPaidCents >= totalDueCents && (totalDueCents > 0 || amountPaidCents > 0)) {
    paymentStatus = 'paid';
  } else if (amountPaidCents > 0) {
    paymentStatus = 'partially_paid';
  }

  return {
    ...order,
    lines: updatedLines,
    orderDiscounts: updatedOrderDiscounts,
    subtotalCents,
    lineDiscountCents,
    compCents,
    happyHourCents,
    orderDiscountCents,
    discountCents,
    serviceChargeCents,
    taxCents,
    totalDueCents,
    amountPaidCents,
    refundedAmountCents,
    paymentStatus,
  };
}
