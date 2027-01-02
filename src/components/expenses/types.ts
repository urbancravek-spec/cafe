export type CostType = 'COGS' | 'OPEX';
export type BillPaymentMode = 'CASH' | 'UPI' | 'BANK' | 'CREDIT';
export type BillStatus = 'DRAFT' | 'APPROVED' | 'ARCHIVED';

export interface BillLineItemRecord {
  id?: string;
  raw_text: string;
  master_item_id: string | null;
  quantity: number;
  unit: string;
  unit_price: number;
  line_total: number;
  unit_multiplier: number;
  confidence_score: number;
  remember_alias?: boolean;
}

export interface BillRecord {
  id: string;
  vendor_id: string | null;
  vendor_name_raw: string;
  bill_date: string;
  invoice_number: string;
  cost_type: CostType;
  category: string;
  subtotal: number;
  tax_amount: number;
  total_amount: number;
  payment_mode: BillPaymentMode;
  image_url: string;
  status: BillStatus;
  entry_source: 'OCR_UPLOAD' | 'MANUAL' | 'RECURRING';
  has_math_mismatch: boolean;
  is_duplicate: boolean;
  notes: string;
  ocr_error?: string;
  line_items: BillLineItemRecord[];
}

export interface MasterItemRecord {
  id: string;
  name: string;
  base_unit: 'g' | 'ml' | 'pcs';
  current_stock_qty: number;
  latest_unit_cost: number;
}

export interface ExpenseSummary {
  start_date: string;
  end_date: string;
  total_cogs: number;
  total_opex: number;
  total_expenses: number;
  by_category: Record<string, number>;
  total_sales: number;
  food_cost_pct: number;
  gross_profit: number;
  net_profit: number;
}

export interface RecurringExpenseRecord {
  id: string;
  title: string;
  cost_type: CostType;
  category: string;
  amount: number;
  day_of_month: number;
  is_active: boolean;
  last_generated_month: string;
}

export const COGS_CATEGORIES = ['Meat', 'Dairy', 'Vegetables', 'Groceries', 'Beverages', 'Packaging', 'Other'];
export const OPEX_CATEGORIES = ['LPG Gas', 'Rent', 'Utilities', 'Salaries', 'Maintenance', 'Other'];
export const ALL_EXPENSE_CATEGORIES = Array.from(new Set([...COGS_CATEGORIES, ...OPEX_CATEGORIES]));

export const QUICK_PRESETS: Array<{
  label: string;
  cost_type: CostType;
  category: string;
  amount: number;
  payment_mode: BillPaymentMode;
  vendor_name: string;
}> = [
  { label: 'Commercial LPG Cylinder', cost_type: 'OPEX', category: 'LPG Gas', amount: 1850, payment_mode: 'CASH', vendor_name: 'Indane Gas Agency' },
  { label: 'Daily Veg Cash', cost_type: 'COGS', category: 'Vegetables', amount: 1200, payment_mode: 'CASH', vendor_name: 'Local Mandi' },
  { label: 'Ice / Water', cost_type: 'COGS', category: 'Beverages', amount: 250, payment_mode: 'CASH', vendor_name: 'Water Supplier' },
  { label: 'Staff Advance', cost_type: 'OPEX', category: 'Salaries', amount: 500, payment_mode: 'CASH', vendor_name: 'Staff Cash Advance' },
];
