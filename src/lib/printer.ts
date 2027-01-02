/** Thermal printer transport (Android Native Bluetooth Classic SPP + WebUSB + Web Bluetooth). Local-only, non-blocking, serialised queue. */
import { Capacitor, registerPlugin } from '@capacitor/core';

export interface BluetoothDeviceInfo {
  name: string;
  address: string;
}

interface BluetoothPrinterNative {
  listPaired(): Promise<{ devices: BluetoothDeviceInfo[] }>;
  print(options: { address: string; data: string }): Promise<{ ok: boolean }>;
  disconnect(): Promise<void>;
}

const BluetoothPrinter = registerPlugin<BluetoothPrinterNative>('BluetoothPrinter');

const SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
];
const CHARS: Record<string, string> = {
  '000018f0-0000-1000-8000-00805f9b34fb': '00002af1-0000-1000-8000-00805f9b34fb',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455': '49535343-8841-43f4-a8d4-ecbe34729bb3',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2': 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f',
};
const KEY = 'counter_pos_printer_v1';
const CHUNK = 100;

export type SavedPrinter = { kind: 'usb' | 'webbt' | 'android_bt'; name: string; address?: string };
let usbDev: any;
let webChar: any;
let queue: Promise<unknown> = Promise.resolve();

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function isNativeAndroidPrinter(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export const getPairedPrinter = (): SavedPrinter | null => {
  try { return JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { return null; }
};

export function clearPairedPrinter(): void {
  localStorage.removeItem(KEY);
  usbDev = undefined;
  webChar = undefined;
  if (isNativeAndroidPrinter()) {
    BluetoothPrinter.disconnect().catch(() => undefined);
  }
}

export async function listAndroidBluetoothPrinters(): Promise<BluetoothDeviceInfo[]> {
  const res = await BluetoothPrinter.listPaired();
  return Array.isArray(res?.devices) ? res.devices : [];
}

export function selectAndroidBluetoothPrinter(device: BluetoothDeviceInfo): void {
  localStorage.setItem(
    KEY,
    JSON.stringify({ kind: 'android_bt', name: device.name, address: device.address } satisfies SavedPrinter)
  );
}

export async function pairPrinter(): Promise<string> {
  const nav = navigator as any;
  if (nav.usb) {
    usbDev = await nav.usb.requestDevice({
      filters: [{ classCode: 7 }, { vendorId: 0x04b8 }, { vendorId: 0x0fe6 }, { vendorId: 0x0416 }],
    });
    const name = usbDev.productName || 'USB Thermal Printer';
    localStorage.setItem(KEY, JSON.stringify({ kind: 'usb', name } satisfies SavedPrinter));
    return name;
  }
  if (nav.bluetooth) {
    const dev = await nav.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: SERVICES });
    const gatt = await dev.gatt.connect();
    for (const s of SERVICES) {
      try {
        webChar = await (await gatt.getPrimaryService(s)).getCharacteristic(CHARS[s]);
        break;
      } catch { /* next */ }
    }
    if (!webChar) throw new Error('No printable GATT characteristic found on this Bluetooth device.');
    const name = dev.name || 'Bluetooth Printer';
    localStorage.setItem(KEY, JSON.stringify({ kind: 'webbt', name } satisfies SavedPrinter));
    return name;
  }
  throw new Error('This browser does not support WebUSB or Web Bluetooth. Use Chrome or Edge.');
}

async function writeUsb(data: Uint8Array) {
  if (!usbDev) throw new Error('USB printer disconnected — pair again in Settings');
  if (!usbDev.opened) await usbDev.open();
  if (!usbDev.configuration) await usbDev.selectConfiguration(1);
  const iface = usbDev.configuration.interfaces.find((i: any) => i.alternates.some((a: any) => a.interfaceClass === 7))
    ?? usbDev.configuration.interfaces[0];
  if (!iface.claimed) await iface.claimInterface(iface.interfaceNumber);
  const ep = iface.alternates[0].endpoints.find((e: any) => e.direction === 'out');
  await usbDev.transferOut(ep.endpointNumber, data as BufferSource);
}

export function isPrinterReady(): boolean {
  if (usbDev || webChar) return true;
  if (isNativeAndroidPrinter()) {
    const p = getPairedPrinter();
    return Boolean(p?.kind === 'android_bt' && p.address);
  }
  return false;
}

export function printBytes(data: Uint8Array): Promise<void> {
  const run = async () => {
    const p = getPairedPrinter();
    if (!p) throw new Error('No thermal printer paired. Pair one in Settings.');
    if (p.kind === 'android_bt') {
      if (!isNativeAndroidPrinter() || !p.address) {
        throw new Error('Bluetooth printer unavailable — pair again in Settings.');
      }
      await BluetoothPrinter.print({ address: p.address, data: uint8ToBase64(data) });
      return;
    }
    if (p.kind === 'usb') return writeUsb(data);
    if (!webChar) throw new Error('Bluetooth printer disconnected — pair again in Settings');
    for (let i = 0; i < data.length; i += CHUNK) {
      await webChar.writeValueWithoutResponse(data.slice(i, i + CHUNK));
    }
  };
  const next = queue.then(run);
  queue = next.catch(() => undefined);
  return next;
}
