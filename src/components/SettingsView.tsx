import { useEffect, useState } from 'react';
import { RestaurantSettings, Operator } from '../types';
import { Esc } from '../lib/escpos';
import {
  BluetoothDeviceInfo,
  clearPairedPrinter,
  getPairedPrinter,
  isNativeAndroidPrinter,
  listAndroidBluetoothPrinters,
  pairPrinter,
  printBytes,
  selectAndroidBluetoothPrinter,
} from '../lib/printer';
import { 
  Building2, 
  Percent, 
  Receipt, 
  Users, 
  Database, 
  Download, 
  RotateCcw, 
  Plus, 
  Pencil, 
  Trash2, 
  AlertTriangle,
  Check
} from 'lucide-react';

interface SettingsViewProps {
  settings: RestaurantSettings;
  operators: Operator[];
  storageBytesUsed: number;
  onSaveSettings: (settings: RestaurantSettings) => void;
  onSaveOperators: (operators: Operator[]) => void;
  onExportCSV: (type: 'orders' | 'history' | 'payments' | 'shifts' | 'menu' | 'customers') => void;
  onResetDemoData: () => void;
  onShowToast: (msg: string, type: 'success' | 'warning' | 'error' | 'info') => void;
}

export function SettingsView({
  settings,
  operators,
  storageBytesUsed,
  onSaveSettings,
  onSaveOperators,
  onExportCSV,
  onResetDemoData,
  onShowToast,
}: SettingsViewProps) {
  // Local form state for settings
  const [name, setName] = useState(settings.restaurantName || settings.name || 'Urban Crave');
  const [address, setAddress] = useState(settings.address || '');
  const [phone, setPhone] = useState(settings.phone || '');
  const [taxRatePercent, setTaxRatePercent] = useState(settings.taxRatePercent.toString());
  const [serviceChargeEnabled, setServiceChargeEnabled] = useState(settings.serviceChargeEnabled);
  const [serviceChargePercent, setServiceChargePercent] = useState(settings.serviceChargePercent.toString());
  const [receiptHeader, setReceiptHeader] = useState(settings.receiptHeader || '');
  const [receiptFooter, setReceiptFooter] = useState(settings.receiptFooter || '');
  const [receiptTaxId, setReceiptTaxId] = useState(settings.receiptTaxId || '');
  const [upiId, setUpiId] = useState(settings.upiId || '');

  useEffect(() => {
    setUpiId(settings.upiId || '');
  }, [settings.upiId]);
  const [paperWidth, setPaperWidth] = useState<58 | 80>(settings.paperWidth ?? 80);
  const [printerName, setPrinterName] = useState(getPairedPrinter()?.name || '');
  const [btModalOpen, setBtModalOpen] = useState(false);
  const [btDevices, setBtDevices] = useState<BluetoothDeviceInfo[]>([]);
  const [btLoading, setBtLoading] = useState(false);
  const [kdsWarnMinutes, setKdsWarnMinutes] = useState(String(settings.kdsWarnMinutes ?? 8));
  const [kdsLateMinutes, setKdsLateMinutes] = useState(String(settings.kdsLateMinutes ?? 15));
  const [kdsError, setKdsError] = useState('');
  const [registerTileStyle, setRegisterTileStyle] = useState<'photo' | 'compact'>(
    settings.registerTileStyle ?? 'photo'
  );

  // Operator modal state
  const [isOpModalOpen, setIsOpModalOpen] = useState(false);
  const [editingOp, setEditingOp] = useState<Operator | null>(null);
  const [opName, setOpName] = useState('');
  const [opRole, setOpRole] = useState<'manager' | 'server' | 'cashier'>('server');
  const [opPin, setOpPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [pinError, setPinError] = useState('');

  // Reset confirmation state
  const [isResetConfirmOpen, setIsResetConfirmOpen] = useState(false);

  // Save Settings handler
  const handleSaveAllSettings = () => {
    const parsedTax = parseFloat(taxRatePercent);
    const parsedSC = parseFloat(serviceChargePercent);
    const parsedWarn = parseInt(kdsWarnMinutes, 10);
    const parsedLate = parseInt(kdsLateMinutes, 10);

    if (isNaN(parsedTax) || parsedTax < 0) {
      onShowToast('Enter a valid tax rate percentage', 'error');
      return;
    }

    if (isNaN(parsedWarn) || parsedWarn < 1 || parsedWarn > 60 || isNaN(parsedLate) || parsedLate <= parsedWarn) {
      setKdsError('Late must be more than Watch.');
      return;
    }
    setKdsError('');

    const updated: RestaurantSettings = {
      ...settings,
      name: name.trim() || 'Urban Crave',
      restaurantName: name.trim() || 'Urban Crave',
      address: address.trim(),
      phone: phone.trim(),
      taxRatePercent: parsedTax,
      serviceChargeEnabled,
      serviceChargePercent: isNaN(parsedSC) ? 0 : parsedSC,
      receiptHeader: receiptHeader.trim(),
      receiptFooter: receiptFooter.trim(),
      receiptTaxId: receiptTaxId.trim(),
      upiId: upiId.trim(),
      paperWidth,
      kdsWarnMinutes: parsedWarn,
      kdsLateMinutes: parsedLate,
      registerTileStyle,
    };

    onSaveSettings(updated);
    onShowToast('Settings updated successfully', 'success');
  };

  // Add / Edit Operator
  const handleOpenOpModal = (op?: Operator) => {
    if (op) {
      setEditingOp(op);
      setOpName(op.name);
      setOpRole(op.role || 'server');
      setOpPin(op.pin || '1234');
    } else {
      setEditingOp(null);
      setOpName('');
      setOpRole('server');
      setOpPin('1234');
    }
    setPinError('');
    setShowPin(false);
    setIsOpModalOpen(true);
  };

  const handleSaveOperator = () => {
    if (!opName.trim()) {
      onShowToast('Operator name is required', 'error');
      return;
    }
    if (!/^\d{4}$/.test(opPin.trim())) {
      setPinError('PIN must be 4 digits.');
      return;
    }
    setPinError('');

    const words = opName.trim().split(/\s+/);
    const initials = words.length > 1 
      ? (words[0][0] + words[words.length - 1][0]).toUpperCase()
      : opName.trim().slice(0, 2).toUpperCase();

    let updated: Operator[];
    if (editingOp) {
      updated = operators.map((o) =>
        o.id === editingOp.id
          ? { ...o, name: opName.trim(), initials, role: opRole, pin: opPin.trim() }
          : o
      );
    } else {
      const newOp: Operator = {
        id: `op-${Date.now()}`,
        name: opName.trim(),
        initials,
        role: opRole,
        pin: opPin.trim(),
        active: true,
      };
      updated = [...operators, newOp];
    }

    onSaveOperators(updated);
    setIsOpModalOpen(false);
    onShowToast(`Operator ${opName} saved`, 'success');
  };

  const handleDeleteOperator = (opId: string) => {
    if (operators.length <= 1) {
      onShowToast('Cannot delete the last remaining operator', 'error');
      return;
    }
    const updated = operators.filter((o) => o.id !== opId);
    onSaveOperators(updated);
    onShowToast('Operator removed', 'info');
  };

  return (
    <div className="flex-1 flex flex-col p-4 lg:p-6 max-w-[1440px] w-full mx-auto overflow-y-auto">
      {/* Header */}
      <div className="flex justify-between items-center pb-4 border-b border-[#E3D5BE]">
        <div>
          <h1 className="text-[24px] font-semibold text-[#2B1B12] leading-tight">
            Settings
          </h1>
          <p className="text-[13px] text-[#6B584C] mt-0.5">
            Store identity, tax rules, receipts, staff access, and data backups
          </p>
        </div>

        <button
          onClick={handleSaveAllSettings}
          className="h-[40px] px-5 rounded-md bg-[#6E1414] text-white text-[13px] font-semibold hover:bg-[#550E0E] transition-colors"
        >
          Save Changes
        </button>
      </div>

      <div className="my-6 flex flex-col gap-8">
        {/* 1. Restaurant Identity */}
        <div className="bg-white rounded-lg border border-[#E3D5BE] p-6 flex flex-col gap-4">
          <div className="flex items-center gap-2 pb-2 border-b border-[#E3D5BE]">
            <Building2 className="w-5 h-5 text-[#6E1414]" />
            <h2 className="text-[17px] font-bold text-[#2B1B12]">
              Restaurant Identity
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-[13px]">
            <div>
              <label className="font-medium text-[#2B1B12] block mb-1">
                Restaurant Name
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[14px]"
              />
            </div>

            <div>
              <label className="font-medium text-[#2B1B12] block mb-1">
                Phone Number
              </label>
              <input
                type="text"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[14px]"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="font-medium text-[#2B1B12] block mb-1">
                Address
              </label>
              <input
                type="text"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[14px]"
              />
            </div>

            <div>
              <label className="font-medium text-[#2B1B12] block mb-1">
                Currency
              </label>
              <input
                type="text"
                disabled
                value="USD ($) - Single currency"
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] bg-[#FAF6EE] text-[13px] text-[#6B584C]"
              />
            </div>

            <div>
              <label className="font-medium text-[#2B1B12] block mb-1">
                Service Timezone
              </label>
              <input
                type="text"
                disabled
                value={settings.timezone}
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] bg-[#FAF6EE] text-[13px] text-[#6B584C]"
              />
            </div>
          </div>
        </div>

        {/* 2. Tax & Service Charge */}
        <div className="bg-white rounded-lg border border-[#E3D5BE] p-6 flex flex-col gap-4">
          <div className="flex items-center gap-2 pb-2 border-b border-[#E3D5BE]">
            <Percent className="w-5 h-5 text-[#6E1414]" />
            <h2 className="text-[17px] font-bold text-[#2B1B12]">
              Tax & Service Charge
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-[13px]">
            <div>
              <label className="font-medium text-[#2B1B12] block mb-1">
                Standard Sales Tax Rate (%)
              </label>
              <input
                type="number"
                step="0.01"
                value={taxRatePercent}
                onChange={(e) => setTaxRatePercent(e.target.value)}
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[14px] font-bold tabular-nums"
              />
              <span className="text-[11px] text-[#6B584C] mt-0.5 block">
                Applied to standard tax-treated menu items.
              </span>
            </div>

            <div className="flex flex-col gap-2">
              <label className="font-medium text-[#2B1B12] block">
                Service Charge (Auto-Gratuity)
              </label>
              <div className="flex items-center gap-3">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={serviceChargeEnabled}
                    onChange={(e) => setServiceChargeEnabled(e.target.checked)}
                    className="text-[#6E1414] focus:ring-[#6E1414]"
                  />
                  <span className="text-[13px] font-semibold text-[#2B1B12]">
                    Enable service charge
                  </span>
                </label>

                {serviceChargeEnabled && (
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      step="0.5"
                      value={serviceChargePercent}
                      onChange={(e) => setServiceChargePercent(e.target.value)}
                      className="h-[36px] w-20 px-2 rounded border border-[#E3D5BE] text-[13px] font-bold text-center tabular-nums"
                    />
                    <span className="text-[13px] text-[#6B584C]">%</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* 3. Receipt Customization */}
        <div className="bg-white rounded-lg border border-[#E3D5BE] p-6 flex flex-col gap-4">
          <div className="flex items-center gap-2 pb-2 border-b border-[#E3D5BE]">
            <Receipt className="w-5 h-5 text-[#6E1414]" />
            <h2 className="text-[17px] font-bold text-[#2B1B12]">
              Printed Receipt Customization
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-[13px]">
            <div>
              <label className="font-medium text-[#2B1B12] block mb-1">
                GSTIN (printed on bills)
              </label>
              <input
                type="text"
                value={receiptTaxId}
                onChange={(e) => setReceiptTaxId(e.target.value.toUpperCase())}
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[14px]"
              />
            </div>

            <div>
              <label className="font-medium text-[#2B1B12] block mb-1">
                UPI ID (for payment QR)
              </label>
              <input
                type="text"
                placeholder="yourcafe@upi"
                value={upiId}
                onChange={(e) => setUpiId(e.target.value.trim())}
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[14px]"
              />
            </div>

            <div>
              <label className="font-medium text-[#2B1B12] block mb-1">
                Header Greeting
              </label>
              <input
                type="text"
                value={receiptHeader}
                onChange={(e) => setReceiptHeader(e.target.value)}
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[14px]"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="font-medium text-[#2B1B12] block mb-1">
                Footer Message
              </label>
              <input
                type="text"
                value={receiptFooter}
                onChange={(e) => setReceiptFooter(e.target.value)}
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[14px]"
              />
            </div>

            <div>
              <label className="font-medium text-[#2B1B12] block mb-1">
                Thermal Paper Width
              </label>
              <select
                value={paperWidth}
                onChange={(e) => setPaperWidth(Number(e.target.value) as 58 | 80)}
                className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[14px] bg-white"
              >
                <option value={80}>80mm (48 chars/line)</option>
                <option value={58}>58mm (32 chars/line)</option>
              </select>
            </div>

            <div className="flex flex-wrap items-end gap-2">
              <button
                type="button"
                onClick={async () => {
                  try {
                    if (isNativeAndroidPrinter()) {
                      setBtModalOpen(true);
                      setBtLoading(true);
                      try {
                        const devs = await listAndroidBluetoothPrinters();
                        setBtDevices(devs);
                      } finally {
                        setBtLoading(false);
                      }
                      return;
                    }
                    const n = await pairPrinter();
                    setPrinterName(n);
                    onShowToast(`Paired: ${n}`, 'success');
                  } catch (e) {
                    setBtModalOpen(false);
                    onShowToast((e as Error).message, 'error');
                  }
                }}
                className="h-[40px] px-3 rounded border border-[#E3D5BE] bg-[#FAF6EE] text-[13px] font-medium hover:bg-[#EAE8E1] cursor-pointer"
              >
                {printerName ? `Printer: ${printerName}` : 'Pair Thermal Printer'}
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await printBytes(new Esc().init().align('c').line(`Test Print ${paperWidth}mm`).line('0123456789'.repeat(paperWidth === 80 ? 4 : 3)).feed(3).cut().bytes());
                    onShowToast('Test print sent', 'success');
                  } catch (e) {
                    onShowToast((e as Error).message, 'error');
                  }
                }}
                className="h-[40px] px-3 rounded bg-[#6E1414] text-white text-[13px] font-medium hover:bg-[#550E0E] cursor-pointer"
              >
                Test Print
              </button>
              {printerName && (
                <button
                  type="button"
                  onClick={() => {
                    clearPairedPrinter();
                    setPrinterName('');
                    onShowToast('Thermal printer unpaired', 'info');
                  }}
                  className="h-[40px] px-3 rounded border border-[#AD3030]/30 bg-[#FDECEC] text-[#AD3030] text-[12px] font-medium hover:bg-[#fad7d7] cursor-pointer"
                >
                  Unpair
                </button>
              )}
            </div>
          </div>
        </div>

        {/* 4. Staff Operators Manager */}
        <div className="bg-white rounded-lg border border-[#E3D5BE] p-6 flex flex-col gap-4">
          <div className="flex items-center justify-between pb-2 border-b border-[#E3D5BE]">
            <div className="flex items-center gap-2">
              <Users className="w-5 h-5 text-[#6E1414]" />
              <h2 className="text-[17px] font-bold text-[#2B1B12]">
                Staff Operators ({operators.length})
              </h2>
            </div>
            <button
              onClick={() => handleOpenOpModal()}
              className="h-[34px] px-3 rounded-md bg-[#2B1B12] text-white text-[12px] font-semibold hover:bg-black flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Operator
            </button>
          </div>

          <div className="border border-[#E3D5BE] rounded-lg divide-y divide-[#E3D5BE]">
            {operators.map((op) => (
              <div
                key={op.id}
                className="p-3.5 flex items-center justify-between hover:bg-[#FAF6EE]"
              >
                <div>
                  <span className="font-bold text-[14px] text-[#2B1B12]">
                    {op.name}
                  </span>
                  <div className="flex items-center gap-2 text-[12px] text-[#6B584C] mt-0.5">
                    <span className="capitalize font-medium">{op.role || 'Staff'}</span>
                    <span>• PIN: ••••</span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    onClick={() => handleOpenOpModal(op)}
                    className="p-1.5 rounded text-[#6B584C] hover:text-[#2B1B12] hover:bg-[#E3D5BE]"
                  >
                    <Pencil className="w-4 h-4" />
                  </button>
                  {operators.length > 1 && (
                    <button
                      onClick={() => handleDeleteOperator(op.id)}
                      className="p-1.5 rounded text-[#AD3030] hover:bg-[#FDECEC]"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Kitchen display & Register */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-white rounded-lg border border-[#E3D5BE] p-6 flex flex-col gap-4">
            <h2 className="text-[17px] font-bold text-[#2B1B12] pb-2 border-b border-[#E3D5BE]">
              Kitchen display
            </h2>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="kds-warn" className="text-[13px] font-medium text-[#2B1B12] block mb-1">
                  Watch after (minutes)
                </label>
                <input
                  id="kds-warn"
                  type="number"
                  min={1}
                  max={60}
                  value={kdsWarnMinutes}
                  onChange={(e) => {
                    setKdsWarnMinutes(e.target.value);
                    setKdsError('');
                  }}
                  className="h-11 px-3 w-full rounded-[6px] border border-[#E3D5BE] text-[14px] tabular-nums"
                />
              </div>
              <div>
                <label htmlFor="kds-late" className="text-[13px] font-medium text-[#2B1B12] block mb-1">
                  Late after (minutes)
                </label>
                <input
                  id="kds-late"
                  type="number"
                  min={2}
                  max={120}
                  value={kdsLateMinutes}
                  onChange={(e) => {
                    setKdsLateMinutes(e.target.value);
                    setKdsError('');
                  }}
                  className="h-11 px-3 w-full rounded-[6px] border border-[#E3D5BE] text-[14px] tabular-nums"
                />
              </div>
            </div>
            {kdsError && <p className="text-[12px] text-[#AD3030]">{kdsError}</p>}
          </div>

          <div className="bg-white rounded-lg border border-[#E3D5BE] p-6 flex flex-col gap-4">
            <h2 className="text-[17px] font-bold text-[#2B1B12] pb-2 border-b border-[#E3D5BE]">
              Register
            </h2>
            <div className="space-y-2">
              <span className="text-[13px] font-medium text-[#2B1B12] block">Tile style</span>
              <div className="grid grid-cols-2 gap-2.5">
                <label className={`h-11 px-3 rounded-[6px] border flex items-center gap-2 text-[13px] font-semibold cursor-pointer ${registerTileStyle === 'photo' ? 'bg-[#FDF4E7] border-[#6E1414] text-[#6E1414]' : 'border-[#E3D5BE]'}`}>
                  <input
                    type="radio"
                    name="tile-style"
                    checked={registerTileStyle === 'photo'}
                    onChange={() => setRegisterTileStyle('photo')}
                    className="accent-[#6E1414]"
                  />
                  <span>Photo tiles</span>
                </label>
                <label className={`h-11 px-3 rounded-[6px] border flex items-center gap-2 text-[13px] font-semibold cursor-pointer ${registerTileStyle === 'compact' ? 'bg-[#FDF4E7] border-[#6E1414] text-[#6E1414]' : 'border-[#E3D5BE]'}`}>
                  <input
                    type="radio"
                    name="tile-style"
                    checked={registerTileStyle === 'compact'}
                    onChange={() => setRegisterTileStyle('compact')}
                    className="accent-[#6E1414]"
                  />
                  <span>Compact text tiles</span>
                </label>
              </div>
            </div>
          </div>
        </div>

        {/* 5. Backup, CSV Export & Demo Reset */}
        <div className="bg-white rounded-lg border border-[#E3D5BE] p-6 flex flex-col gap-5">
          <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#E3D5BE]">
            <div className="flex items-center gap-2">
              <Database className="w-5 h-5 text-[#6E1414]" />
              <h2 className="text-[17px] font-bold text-[#2B1B12]">Data</h2>
            </div>
            <span className="text-[12px] text-[#6B584C] tabular-nums">
              Storage used: {Math.round(storageBytesUsed / 1024).toLocaleString('en-US')} KB of about 5,000 KB
            </span>
          </div>

          <p className="text-[13px] text-[#6B584C]">
            Everything Counter records is stored in this browser's localStorage. Clearing site data or using another browser starts fresh.
          </p>

          {/* CSV Exports */}
          <div>
            <span className="text-[13px] font-bold text-[#2B1B12] block mb-2">
              Export Records (CSV Format)
            </span>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => onExportCSV('orders')}
                className="h-[44px] px-3.5 rounded-md border border-[#E3D5BE] bg-white text-[13px] font-medium hover:bg-[#FAF6EE] flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5 text-[#6B584C]" />
                Orders CSV
              </button>
              <button
                onClick={() => onExportCSV('history')}
                className="h-[44px] px-3.5 rounded-md border border-[#E3D5BE] bg-white text-[13px] font-medium hover:bg-[#FAF6EE] flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5 text-[#6B584C]" />
                Order history (14 days)
              </button>
              <button
                onClick={() => onExportCSV('payments')}
                className="h-[38px] px-3.5 rounded-md border border-[#E3D5BE] bg-white text-[13px] font-medium hover:bg-[#FAF6EE] flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5 text-[#6B584C]" />
                Payments CSV
              </button>
              <button
                onClick={() => onExportCSV('shifts')}
                className="h-[38px] px-3.5 rounded-md border border-[#E3D5BE] bg-white text-[13px] font-medium hover:bg-[#FAF6EE] flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5 text-[#6B584C]" />
                Shifts CSV
              </button>
              <button
                onClick={() => onExportCSV('menu')}
                className="h-[38px] px-3.5 rounded-md border border-[#E3D5BE] bg-white text-[13px] font-medium hover:bg-[#FAF6EE] flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5 text-[#6B584C]" />
                Menu Items CSV
              </button>
              <button
                onClick={() => onExportCSV('customers')}
                className="h-[38px] px-3.5 rounded-md border border-[#E3D5BE] bg-white text-[13px] font-medium hover:bg-[#FAF6EE] flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5 text-[#6B584C]" />
                Customers CSV
              </button>
            </div>
          </div>

          {/* Reset Demo Data */}
          <div className="pt-4 border-t border-[#E3D5BE] flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
            <div>
              <span className="font-bold text-[14px] text-[#AD3030] block">
                Reset to Demo Seed State
              </span>
              <span className="text-[12px] text-[#6B584C]">
                Restores the initial 30 menu items, 12 tables, customers, and seed history.
              </span>
            </div>

            <button
              onClick={() => setIsResetConfirmOpen(true)}
              className="h-[38px] px-4 rounded-md border border-[#AD3030] text-[#AD3030] text-[13px] font-semibold hover:bg-[#FDECEC] transition-colors flex items-center gap-1.5 shrink-0"
            >
              <RotateCcw className="w-4 h-4" />
              Reset Demo State
            </button>
          </div>
        </div>
      </div>

      {/* Operator Add/Edit Modal */}
      {isOpModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
          <div 
            className="bg-white rounded-lg border border-[#E3D5BE] w-full max-w-sm p-6 flex flex-col gap-4"
            style={{ boxShadow: '0 8px 24px rgba(35,30,20,0.14)' }}
          >
            <div className="flex items-center justify-between pb-3 border-b border-[#E3D5BE]">
              <h3 className="font-semibold text-[17px] text-[#2B1B12]">
                {editingOp ? 'Edit Operator' : 'New Staff Operator'}
              </h3>
              <button
                onClick={() => setIsOpModalOpen(false)}
                className="text-[#6B584C] hover:text-[#2B1B12]"
              >
                ✕
              </button>
            </div>

            <div className="flex flex-col gap-3 text-[13px]">
              <div>
                <label className="font-medium text-[#2B1B12] block mb-1">
                  Name *
                </label>
                <input
                  type="text"
                  value={opName}
                  onChange={(e) => setOpName(e.target.value)}
                  placeholder="e.g. Maya Lin"
                  className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[13px]"
                />
              </div>

              <div>
                <label className="font-medium text-[#2B1B12] block mb-1">
                  Role
                </label>
                <select
                  value={opRole}
                  onChange={(e) => setOpRole(e.target.value as any)}
                  className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[13px] bg-white capitalize"
                >
                  <option value="server">Server</option>
                  <option value="cashier">Cashier</option>
                  <option value="manager">Manager</option>
                </select>
              </div>

              <div>
                <label className="font-medium text-[#2B1B12] block mb-1">
                  Operator Passcode / PIN (4 digits) *
                </label>
                <div className="flex gap-2">
                  <input
                    type={showPin ? 'text' : 'password'}
                    inputMode="numeric"
                    maxLength={4}
                    value={opPin}
                    onChange={(e) => {
                      setOpPin(e.target.value.replace(/\D/g, '').slice(0, 4));
                      setPinError('');
                    }}
                    placeholder="1234"
                    className="h-[44px] px-3 flex-1 rounded border border-[#E3D5BE] text-[14px] tabular-nums"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPin((s) => !s)}
                    className="h-[44px] px-3 rounded border border-[#E3D5BE] text-[13px] font-semibold text-[#2B1B12]"
                  >
                    {showPin ? 'Hide' : 'Show'}
                  </button>
                </div>
                {pinError && <p className="mt-1 text-[12px] text-[#AD3030]">{pinError}</p>}
              </div>
            </div>

            <div className="pt-3 border-t border-[#E3D5BE] flex justify-end gap-2">
              <button
                onClick={() => setIsOpModalOpen(false)}
                className="h-[40px] px-4 rounded border border-[#E3D5BE] text-[14px]"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveOperator}
                className="h-[40px] px-5 rounded bg-[#6E1414] text-white text-[14px] font-semibold hover:bg-[#550E0E]"
              >
                Save operator
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Android Bluetooth Printer Picker Modal */}
      {btModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-[#E3D5BE] w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E3D5BE] flex items-center justify-between">
              <div>
                <h3 className="text-[16px] font-bold text-[#2B1B12]">Select Bluetooth Thermal Printer</h3>
                <p className="text-[12px] text-[#6B584C] mt-0.5">
                  Pair your EZO / ESC-POS printer in Android Bluetooth settings first, then tap it below.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setBtModalOpen(false)}
                className="px-2 py-1 text-[#6B584C] hover:text-[#2B1B12] text-[14px] font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>
            <div className="p-4 max-h-72 overflow-y-auto divide-y divide-[#E3D5BE]">
              {btLoading ? (
                <p className="py-6 text-center text-[13px] text-[#6B584C]">Loading paired Bluetooth devices…</p>
              ) : btDevices.length === 0 ? (
                <p className="py-6 text-center text-[13px] text-[#6B584C]">
                  No paired Bluetooth devices found. Turn on your EZO printer, pair it in Android Bluetooth Settings (PIN 0000 or 1234), then tap Refresh.
                </p>
              ) : (
                btDevices.map((dev) => (
                  <button
                    key={dev.address}
                    type="button"
                    onClick={() => {
                      selectAndroidBluetoothPrinter(dev);
                      setPrinterName(dev.name);
                      setBtModalOpen(false);
                      onShowToast(`Connected: ${dev.name} — auto-print enabled for Bills & KOTs`, 'success');
                    }}
                    className="w-full py-3 px-2 text-left hover:bg-[#FAF6EE] flex items-center justify-between gap-2 cursor-pointer"
                  >
                    <div>
                      <div className="text-[14px] font-semibold text-[#2B1B12]">{dev.name}</div>
                      <div className="text-[11px] text-[#6B584C] font-mono">{dev.address}</div>
                    </div>
                    {printerName === dev.name && <Check className="w-4 h-4 text-[#256044]" />}
                  </button>
                ))
              )}
            </div>
            <div className="px-5 py-3 border-t border-[#E3D5BE] bg-[#FAF6EE] flex items-center justify-between">
              <button
                type="button"
                disabled={btLoading}
                onClick={async () => {
                  setBtLoading(true);
                  try {
                    setBtDevices(await listAndroidBluetoothPrinters());
                  } catch (e) {
                    onShowToast((e as Error).message, 'error');
                  } finally {
                    setBtLoading(false);
                  }
                }}
                className="h-9 px-3 rounded border border-[#E3D5BE] bg-white text-[13px] font-medium hover:bg-[#F2EFE8] cursor-pointer"
              >
                Refresh List
              </button>
              <button
                type="button"
                onClick={() => setBtModalOpen(false)}
                className="h-9 px-4 rounded bg-[#2B1B12] text-white text-[13px] font-medium cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reset Confirmation Dialog */}
      {isResetConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
          <div 
            className="bg-white rounded-lg border border-[#E3D5BE] w-full max-w-md p-6 flex flex-col gap-4"
            style={{ boxShadow: '0 8px 24px rgba(35,30,20,0.14)' }}
          >
            <div className="flex items-center gap-2 text-[#AD3030]">
              <AlertTriangle className="w-5 h-5" />
              <h3 className="font-semibold text-[17px] text-[#2B1B12]">
                Confirm Reset to Demo State?
              </h3>
            </div>
            <p className="text-[13px] text-[#6B584C]">
              This replaces every order, reservation, rule and stock count with the sample restaurant, dated today. Your changes will be lost.
            </p>
            <div className="pt-3 border-t border-[#E3D5BE] flex justify-end gap-2">
              <button
                onClick={() => setIsResetConfirmOpen(false)}
                className="h-[44px] px-4 rounded border border-[#E3D5BE] text-[14px]"
              >
                Keep my data
              </button>
              <button
                onClick={() => {
                  onResetDemoData();
                  setIsResetConfirmOpen(false);
                }}
                className="h-[44px] px-5 rounded bg-[#AD3030] text-white text-[14px] font-semibold hover:bg-[#8f2525]"
              >
                Reset demo data
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
