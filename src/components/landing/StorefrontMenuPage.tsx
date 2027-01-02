import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Banknote, Briefcase, Check, ChevronDown, Clock, Home, LocateFixed, LogOut, MapPin, Minus, Phone, Plus, QrCode, RotateCcw, Search, ShoppingBag, Smartphone, Trash2, User as UserIcon, UtensilsCrossed, X } from 'lucide-react';
import QRCode from 'qrcode';
import { AnimatePresence, motion } from 'motion/react';
import { api, API_BASE, type BackendSession } from '../../lib/backend';
import { getSavedCustomerLocation, requestCustomerLocation, saveCustomerLocation } from '../../lib/location';
import {
  addSavedAddress,
  CustomerOrderRecord,
  CustomerProfileData,
  getDefaultAddress,
  loadCustomerProfile,
  recordCustomerOrder,
  removeSavedAddress,
  saveCustomerProfile,
  setDefaultAddressId,
} from '../../lib/customerProfile';
import { CafeLoader3D } from '../CafeLoader3D';
import type { MenuItem } from '../../types';
import {
  addSlugToStorefrontCart,
  CAFE_WHEAT_CATALOG,
  consumePendingCartItem,
  getStorefrontCart,
  saveStorefrontCart,
  slugifyItemName,
  StorefrontCartEntry,
  StorefrontCatalogItem,
} from '../../lib/storefrontCart';

interface StorefrontMenuPageProps {
  cafeSlug?: string;
  tableLabel?: string | null;
  menuItems: MenuItem[];
  session: BackendSession | null;
  initialAddSlug?: string | null;
  openCartInitially?: boolean;
  onLogout: (skipConfirm?: boolean) => void;
}

interface RemoteDeliveryConfig {
  lat: number | null;
  lng: number | null;
  radius_km: number;
  require_location: boolean;
  delivery_charge?: number;
  delivery_base_km?: number;
  delivery_per_km_charge?: number;
  extra_charge?: number;
  extra_charge_label?: string;
  free_delivery_above?: number;
  allow_cod?: boolean;
}

interface RemotePublicOutlet {
  name: string;
  address?: string | null;
  phone?: string | null;
  upi_id?: string | null;
  delivery?: RemoteDeliveryConfig;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeCategoryName(raw?: string | null): string {
  const s = (raw || '').trim();
  if (!s || UUID_RE.test(s)) return 'Specials';
  return s;
}

interface CachedStorefrontMenu {
  outlet: RemotePublicOutlet | null;
  items: Array<StorefrontCatalogItem & { backendId?: string }>;
}

function readCachedStorefrontMenu(slug: string): CachedStorefrontMenu | null {
  try {
    const raw = localStorage.getItem(`storefront_menu_cache_v1_${slug}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedStorefrontMenu;
    if (!parsed || !Array.isArray(parsed.items) || parsed.items.length === 0) return null;
    // Reject any stale cache that has UUIDs as category names
    if (parsed.items.some((i) => !i.category || UUID_RE.test(i.category))) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCachedStorefrontMenu(slug: string, data: CachedStorefrontMenu) {
  try {
    // Strip large inline base64 images from localStorage cache to avoid filling the 5MB quota
    const slim: CachedStorefrontMenu = {
      outlet: data.outlet,
      items: data.items.map((i) =>
        i.image && i.image.startsWith('data:') ? { ...i, image: undefined } : i
      ),
    };
    localStorage.setItem(`storefront_menu_cache_v1_${slug}`, JSON.stringify(slim));
  } catch {
    // ignore quota errors
  }
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(Math.max(0, Math.min(1, a))));
}

export function StorefrontMenuPage({
  cafeSlug = 'urban-crave',
  tableLabel = null,
  menuItems,
  session,
  initialAddSlug,
  openCartInitially = false,
  onLogout,
}: StorefrontMenuPageProps) {
  const activeSlug = (cafeSlug || 'urban-crave').trim().toLowerCase();
  const isDineInTable = Boolean(tableLabel && tableLabel.trim());
  const cleanTableLabel = (tableLabel || '').trim();
  const isDefaultCafe = activeSlug === 'urban-crave';
  const initialCache = useMemo(() => readCachedStorefrontMenu(activeSlug), [activeSlug]);
  const [remoteOutlet, setRemoteOutlet] = useState<RemotePublicOutlet | null>(() => initialCache?.outlet ?? null);
  const [remoteItems, setRemoteItems] = useState<Array<StorefrontCatalogItem & { backendId?: string }>>(
    () => initialCache?.items ?? []
  );
  const [cafeNotFound, setCafeNotFound] = useState(false);
  const [loadingMenu, setLoadingMenu] = useState(() => !initialCache);
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('All');
  const [vegOnly, setVegOnly] = useState(false);
  const [cart, setCart] = useState<StorefrontCartEntry[]>(() => getStorefrontCart());
  const [cartOpen, setCartOpen] = useState(openCartInitially);
  const [orderPlaced, setOrderPlaced] = useState(false);
  const [orderPlacedMethod, setOrderPlacedMethod] = useState<'UPI' | 'COD'>('UPI');
  const [orderAddedToTab, setOrderAddedToTab] = useState(false);
  const [submittingOrder, setSubmittingOrder] = useState(false);
  const [checkoutError, setCheckoutError] = useState('');

  // Live Order Progress Tracker (scoped per user & cafe, persisted across refresh, auto-polled every 8s)
  const profileUserKey = (session?.email || session?.name || 'guest').trim().toLowerCase();
  const activeOrderKey = `storefront_active_order_${activeSlug}_${profileUserKey}`;
  const [trackedOrderId, setTrackedOrderId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(activeOrderKey);
    } catch {
      return null;
    }
  });
  const [liveOrder, setLiveOrder] = useState<{
    id: string;
    status: string;
    kot_status?: string | null;
    table_label?: string | null;
    total: number;
    items: { name: string; qty: number }[];
  } | null>(null);

  useEffect(() => {
    if (!trackedOrderId) {
      setLiveOrder(null);
      return;
    }
    let stopped = false;
    const poll = async () => {
      try {
        const r = await fetch(
          `${API_BASE}/public/${encodeURIComponent(activeSlug)}/orders/${encodeURIComponent(trackedOrderId)}`
        );
        if (!r.ok || stopped) return;
        const data = await r.json();
        if (!stopped && data?.id) setLiveOrder(data);
      } catch {
        // ignore transient errors
      }
    };
    poll();
    const t = window.setInterval(poll, 8000);
    return () => {
      stopped = true;
      window.clearInterval(t);
    };
  }, [trackedOrderId, activeSlug]);

  // Customer Profile, Default Location & Order History (isolated per logged-in customer!)
  const [profile, setProfile] = useState<CustomerProfileData>(() => loadCustomerProfile(profileUserKey));
  const [accountOpen, setAccountOpen] = useState(false);
  const [accountTab, setAccountTab] = useState<'orders' | 'addresses' | 'profile'>('orders');
  const [privacyBusy, setPrivacyBusy] = useState(false);
  const [privacyMsg, setPrivacyMsg] = useState('');
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [newAddrLabel, setNewAddrLabel] = useState<'Home' | 'Work' | 'Other'>('Home');
  const [newAddrText, setNewAddrText] = useState('');
  const [remoteOrders, setRemoteOrders] = useState<CustomerOrderRecord[]>([]);

  const defaultAddr = useMemo(() => getDefaultAddress(profile), [profile]);

  // Mandatory delivery location & geofence check (pre-populated from THIS user's default address or GPS)
  const [customerCoords, setCustomerCoords] = useState<{ lat: number; lng: number } | null>(() => {
    const def = getDefaultAddress(loadCustomerProfile(profileUserKey));
    if (def) return { lat: def.lat, lng: def.lng };
    const saved = getSavedCustomerLocation();
    return saved ? { lat: saved.lat, lng: saved.lng } : null;
  });
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState('');
  const [deliveryAddress, setDeliveryAddress] = useState(() => getDefaultAddress(loadCustomerProfile(profileUserKey))?.address || '');
  const [customerPhone, setCustomerPhone] = useState(() => loadCustomerProfile(profileUserKey).defaultPhone || '');

  // Reload isolated profile, phone, address, and active order whenever the signed-in customer changes
  useEffect(() => {
    const nextProf = loadCustomerProfile(profileUserKey);
    setProfile(nextProf);
    setCustomerPhone(nextProf.defaultPhone || '');
    const def = getDefaultAddress(nextProf);
    setDeliveryAddress(def?.address || '');
    if (def) setCustomerCoords({ lat: def.lat, lng: def.lng });
    setRemoteOrders([]);
    try {
      setTrackedOrderId(localStorage.getItem(activeOrderKey));
    } catch {
      setTrackedOrderId(null);
    }

    // Hydrate saved addresses & default phone from cloud so Web and Android APK match 100%
    if (session?.token) {
      api('/public/me/profile', { silentAuth: true })
        .then((cloud) => {
          if (!cloud) return;
          const merged: CustomerProfileData = {
            ...nextProf,
            defaultPhone: cloud.default_phone || nextProf.defaultPhone || '',
            addresses: Array.isArray(cloud.addresses) && cloud.addresses.length > 0 ? cloud.addresses : nextProf.addresses,
          };
          saveCustomerProfile(merged, profileUserKey);
          setProfile(merged);
          if (merged.defaultPhone) setCustomerPhone(merged.defaultPhone);
          const cloudDef = getDefaultAddress(merged);
          if (cloudDef) {
            setDeliveryAddress(cloudDef.address);
            setCustomerCoords({ lat: cloudDef.lat, lng: cloudDef.lng });
          }
        })
        .catch(() => undefined);
    }
  }, [profileUserKey, activeOrderKey, session?.token]);

  const syncCustomerProfileToCloud = (nextProf: CustomerProfileData) => {
    if (!session?.token) return;
    api('/public/me/profile', {
      method: 'PUT',
      silentAuth: true,
      json: {
        default_phone: nextProf.defaultPhone || '',
        addresses: nextProf.addresses || [],
      },
    }).catch(() => undefined);
  };
  const [paymentMethod, setPaymentMethod] = useState<'UPI' | 'COD'>('UPI');
  const [upiRef, setUpiRef] = useState('');
  const [upiQrDataUrl, setUpiQrDataUrl] = useState<string | null>(null);

  // Sync live backend order history & statuses for signed-in customer (and/or phone number)
  useEffect(() => {
    const mapRows = (rows: any[]): CustomerOrderRecord[] =>
      rows.map((o: any) => ({
        id: o.id,
        cafeSlug: activeSlug,
        cafeName: o.cafe_name || cafeDisplayName,
        createdAt: o.created_at || new Date().toISOString(),
        status: o.status || 'PENDING_ACCEPT',
        paymentMethod: o.payment_method === 'UPI' ? 'UPI' : 'COD',
        total: Math.round(Number(o.total) || 0),
        items: (o.items || []).map((i: any) => ({
          slug: slugifyItemName(i.name),
          name: i.name,
          price: Math.round(Number(i.price) || 0),
          qty: Number(i.qty) || 1,
        })),
      }));

    if (session?.token) {
      api(`/public/${encodeURIComponent(activeSlug)}/my-orders`, { silentAuth: true })
        .then((rows) => {
          if (Array.isArray(rows)) setRemoteOrders(mapRows(rows));
        })
        .catch(() => undefined);
    }

    const ph = (profile.defaultPhone || customerPhone).replace(/[^\d+]/g, '');
    if (!accountOpen || ph.length < 10) return;
    fetch(`${API_BASE}/public/${encodeURIComponent(activeSlug)}/orders/by-phone?phone=${encodeURIComponent(ph)}`)
      .then((r) => (r.ok ? r.json() : []))
      .then((rows) => {
        if (!Array.isArray(rows) || rows.length === 0) return;
        setRemoteOrders((prev) => {
          const byId = new Map(prev.map((x) => [x.id, x]));
          for (const m of mapRows(rows)) byId.set(m.id, m);
          return Array.from(byId.values());
        });
      })
      .catch(() => undefined);
  }, [accountOpen, activeSlug, session?.token, profile.defaultPhone, customerPhone]); // eslint-disable-line react-hooks/exhaustive-deps

  const mergedOrderHistory = useMemo(() => {
    const byId = new Map<string, CustomerOrderRecord>();
    for (const o of profile.orders) byId.set(o.id, o);
    for (const r of remoteOrders) {
      const existing = byId.get(r.id);
      byId.set(r.id, existing ? { ...existing, status: r.status } : r);
    }
    return Array.from(byId.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  }, [profile.orders, remoteOrders]);

  // Auto-request GPS once on storefront load if customer is logged in and location not saved yet
  useEffect(() => {
    if (session?.role === 'CUSTOMER' && !customerCoords) {
      requestCustomerLocation().then((loc) => {
        if (loc) setCustomerCoords({ lat: loc.lat, lng: loc.lng });
      });
    }
  }, [session?.role]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch live multi-tenant menu from backend for this cafe slug
  useEffect(() => {
    let cancelled = false;
    setCafeNotFound(false);
    const cached = readCachedStorefrontMenu(activeSlug);
    if (cached) {
      setRemoteOutlet(cached.outlet);
      setRemoteItems(cached.items);
      setLoadingMenu(false);
    } else {
      setLoadingMenu(true);
    }
    fetch(`${API_BASE}/public/${encodeURIComponent(activeSlug)}/menu`)
      .then(async (res) => {
        if (!res.ok) {
          if (res.status === 404 && !isDefaultCafe && !cancelled) {
            setCafeNotFound(true);
            setRemoteOutlet(null);
            setRemoteItems([]);
          }
          return;
        }
        const data = await res.json().catch(() => null);
        if (!data || cancelled) return;
        if (data.outlet) {
          setRemoteOutlet(data.outlet);
        }
        const catById = new Map<string, string>(
          (data.categories || []).map((c: { id: string; name: string }) => [String(c.id), safeCategoryName(c.name)])
        );
        const mapped = (data.items || []).map((i: any) => ({
          backendId: i.id,
          slug: slugifyItemName(i.name),
          name: i.name,
          category: safeCategoryName(catById.get(String(i.category_id)) || i.category_name),
          price: Math.round(Number(i.price) || 0),
          desc: (i.description || '').trim() || 'Freshly prepared to order',
          image: i.image_url || undefined,
          isVeg: i.is_veg !== false,
        }));
        setRemoteItems(mapped);
        if (mapped.length > 0) {
          writeCachedStorefrontMenu(activeSlug, { outlet: data.outlet ?? null, items: mapped });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoadingMenu(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSlug, isDefaultCafe]);

  // Always use the live cloud menu from Postgres when available so Web, Android App, and POS stay 100% identical
  const catalog = useMemo<StorefrontCatalogItem[]>(() => {
    if (loadingMenu) {
      return [];
    }
    if (remoteItems.length > 0) {
      return remoteItems;
    }
    if (!isDefaultCafe) {
      return [];
    }
    const localLive: StorefrontCatalogItem[] = menuItems
      .filter((m) => !m.archived && m.available)
      .map((m) => ({
        slug: slugifyItemName(m.name),
        name: m.name,
        category: safeCategoryName(m.category),
        price: Math.round(m.priceCents / 100),
        desc: m.description || 'Freshly prepared to order',
        image: m.image,
        isVeg: !/chicken|pepperoni|mutton|fish|egg|salmon|prawn/i.test(m.name),
      }));
    return localLive.length > 0 ? localLive : CAFE_WHEAT_CATALOG;
  }, [loadingMenu, isDefaultCafe, remoteItems, menuItems]);

  const cafeDisplayName = remoteOutlet?.name || (isDefaultCafe ? 'Urban Crave' : activeSlug.replace(/-/g, ' '));

  // Drop any stale/removed cart items once the live menu is loaded so checkout never fails on old items
  useEffect(() => {
    if (remoteItems.length === 0) return;
    const bySlug = new Map(remoteItems.map((i) => [i.slug, i]));
    const byName = new Map(remoteItems.map((i) => [i.name.trim().toLowerCase(), i]));
    setCart((prev) => {
      if (prev.length === 0) return prev;
      let changed = false;
      const next: StorefrontCartEntry[] = [];
      for (const entry of prev) {
        const match = bySlug.get(entry.slug) || byName.get(entry.name.trim().toLowerCase());
        if (!match) {
          changed = true;
          continue;
        }
        if (match.price !== entry.price || match.image !== entry.image || match.name !== entry.name) {
          changed = true;
          next.push({ ...entry, slug: match.slug, name: match.name, price: match.price, image: match.image });
        } else {
          next.push(entry);
        }
      }
      if (changed) saveStorefrontCart(next);
      return changed ? next : prev;
    });
  }, [remoteItems]);

  // Auto-consume any pending_cart_item or ?add=<slug> once after login/signup
  const consumedAddRef = useRef<string | null>(null);
  useEffect(() => {
    if (catalog.length === 0) return;
    const key = initialAddSlug || '__pending__';
    if (consumedAddRef.current === key) return;
    const pending = consumePendingCartItem(initialAddSlug);
    consumedAddRef.current = key;
    if (pending) {
      const updated = addSlugToStorefrontCart(pending, catalog);
      setCart(updated);
      if (updated.length > 0) setCartOpen(true);
    }
  }, [initialAddSlug, catalog]);

  const categories = useMemo(
    () => ['All', ...Array.from(new Set(catalog.map((i) => i.category)))],
    [catalog]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.filter((item) => {
      if (vegOnly && !item.isVeg) return false;
      if (selectedCategory !== 'All' && item.category !== selectedCategory) return false;
      if (!q) return true;
      return item.name.toLowerCase().includes(q) || item.desc.toLowerCase().includes(q);
    });
  }, [catalog, search, selectedCategory, vegOnly]);

  // Intercept Android hardware back button cleanly: close drawers / clear filters before exiting
  useEffect(() => {
    const onAndroidBack = (e: Event) => {
      if (cartOpen) {
        e.preventDefault();
        setCartOpen(false);
        return;
      }
      if (accountOpen) {
        e.preventDefault();
        setAccountOpen(false);
        return;
      }
      if (search.trim()) {
        e.preventDefault();
        setSearch('');
        return;
      }
      if (selectedCategory !== 'All') {
        e.preventDefault();
        setSelectedCategory('All');
      }
    };
    window.addEventListener('pos:android-back', onAndroidBack);
    return () => window.removeEventListener('pos:android-back', onAndroidBack);
  }, [cartOpen, accountOpen, search, selectedCategory]);

  const updateQty = (item: StorefrontCatalogItem, delta: number) => {
    setOrderPlaced(false);
    setCart((prev) => {
      const idx = prev.findIndex((c) => c.slug === item.slug);
      let next: StorefrontCartEntry[];
      if (idx === -1 && delta > 0) {
        next = [...prev, { slug: item.slug, name: item.name, price: item.price, image: item.image, qty: 1 }];
      } else if (idx >= 0) {
        const newQty = prev[idx].qty + delta;
        next =
          newQty <= 0
            ? prev.filter((_, i) => i !== idx)
            : prev.map((c, i) => (i === idx ? { ...c, qty: newQty } : c));
      } else {
        next = prev;
      }
      saveStorefrontCart(next);
      return next;
    });
  };

  const clearCart = () => {
    saveStorefrontCart([]);
    setCart([]);
  };

  const totalItems = cart.reduce((s, c) => s + c.qty, 0);
  const subtotal = cart.reduce((s, c) => s + c.price * c.qty, 0);
  const outletGstRate =
    remoteOutlet && typeof (remoteOutlet as any).default_gst_rate === 'number'
      ? Math.max(0, Number((remoteOutlet as any).default_gst_rate))
      : 5;
  const gst = Math.round(subtotal * (outletGstRate / 100));

  const deliveryCfg = remoteOutlet?.delivery || {
    lat: null,
    lng: null,
    radius_km: 10,
    require_location: true,
    delivery_charge: 0,
    delivery_base_km: 0,
    delivery_per_km_charge: 0,
    extra_charge: 0,
    extra_charge_label: 'Packaging & Handling',
    free_delivery_above: 0,
    allow_cod: true,
  };

  const distanceKm = useMemo(() => {
    if (
      !customerCoords ||
      deliveryCfg.lat === null ||
      deliveryCfg.lng === null
    ) {
      return null;
    }
    return haversineKm(deliveryCfg.lat, deliveryCfg.lng, customerCoords.lat, customerCoords.lng);
  }, [customerCoords, deliveryCfg.lat, deliveryCfg.lng]);

  const ownerUpiId = (remoteOutlet?.upi_id || '').trim();
  const baseDeliveryCharge = isDineInTable ? 0 : Math.max(0, Number(deliveryCfg.delivery_charge) || 0);
  const deliveryBaseKm = Math.max(0, Number(deliveryCfg.delivery_base_km) || 0);
  const deliveryPerKm = Math.max(0, Number(deliveryCfg.delivery_per_km_charge) || 0);
  const rawDeliveryCharge = isDineInTable
    ? 0
    : distanceKm !== null && deliveryPerKm > 0
      ? Math.round((baseDeliveryCharge + Math.max(0, Math.ceil(distanceKm - deliveryBaseKm)) * deliveryPerKm) * 100) / 100
      : baseDeliveryCharge;
  const freeAbove = Math.max(0, Number(deliveryCfg.free_delivery_above) || 0);
  const deliveryFee = isDineInTable ? 0 : freeAbove > 0 && subtotal >= freeAbove ? 0 : rawDeliveryCharge;
  const extraFee = isDineInTable ? 0 : Math.max(0, Number(deliveryCfg.extra_charge) || 0);
  const extraFeeLabel = deliveryCfg.extra_charge_label || 'Packaging & Handling';
  const allowCod = deliveryCfg.allow_cod !== false;
  const grandTotal = subtotal + gst + deliveryFee + extraFee;

  const upiPayUri = ownerUpiId
    ? `upi://pay?pa=${encodeURIComponent(ownerUpiId)}&pn=${encodeURIComponent(cafeDisplayName)}&am=${grandTotal}&cu=INR&tn=${encodeURIComponent(`${cafeDisplayName} Order`)}`
    : '';

  // Generate UPI QR code dynamically whenever grandTotal or ownerUpiId changes
  useEffect(() => {
    if (!upiPayUri || paymentMethod !== 'UPI' || !cartOpen || grandTotal <= 0) {
      setUpiQrDataUrl(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(upiPayUri, { width: 170, margin: 1 })
      .then((url) => {
        if (!cancelled) setUpiQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setUpiQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [upiPayUri, paymentMethod, cartOpen, grandTotal]);

  const isOutOfRange = !isDineInTable && distanceKm !== null && distanceKm > deliveryCfg.radius_km;
  const locationMissing = !isDineInTable && deliveryCfg.require_location && !customerCoords;
  const phoneDigits = customerPhone.replace(/[^\d+]/g, '');
  const phoneValid = isDineInTable || /^\+?\d{10,13}$/.test(phoneDigits);
  const canPlaceOrder = !locationMissing && !isOutOfRange && phoneValid && !submittingOrder;

  const handleDetectCustomerLocation = () => {
    if (!navigator.geolocation) {
      setLocationError('Location is not supported on this device/browser.');
      return;
    }
    setLocating(true);
    setLocationError('');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const saved = saveCustomerLocation(pos.coords.latitude, pos.coords.longitude);
        setCustomerCoords({ lat: saved.lat, lng: saved.lng });
        setLocating(false);
      },
      () => {
        setLocating(false);
        setLocationError('Location permission denied. Please allow location access to verify delivery range.');
      },
      { enableHighAccuracy: true, timeout: 12000 }
    );
  };

  const handlePlaceOrder = async () => {
    if (!canPlaceOrder) return;
    setCheckoutError('');
    setSubmittingOrder(true);
    try {
      // Ensure we have live backend menu IDs even if user ordered quickly
      let liveItems = remoteItems;
      if (liveItems.length === 0) {
        const menuRes = await fetch(`${API_BASE}/public/${encodeURIComponent(activeSlug)}/menu`).catch(() => null);
        if (menuRes?.ok) {
          const mdata = await menuRes.json().catch(() => null);
          if (Array.isArray(mdata?.items)) {
            liveItems = mdata.items.map((i: any) => ({
              backendId: i.id,
              slug: slugifyItemName(i.name),
              name: i.name,
              category: 'Specials',
              price: Math.round(Number(i.price) || 0),
              desc: 'Freshly prepared to order',
              image: i.image_url || undefined,
              isVeg: i.is_veg !== false,
            }));
            setRemoteItems(liveItems);
          }
        }
      }

      const bySlug = new Map(liveItems.map((i) => [i.slug, i.backendId]));
      const byName = new Map(liveItems.map((i) => [i.name.trim().toLowerCase(), i.backendId]));
      const backendLines = cart
        .map((c) => {
          const id = bySlug.get(c.slug) || byName.get(c.name.trim().toLowerCase());
          return id ? { menu_item_id: id, qty: c.qty, variant: '', addons: [] } : null;
        })
        .filter(Boolean);

      if (backendLines.length === 0) {
        setCheckoutError('Items in your cart are no longer on the menu. Please clear your cart and add dishes from the current menu.');
        return;
      }

      let createdOrderId = `ord-${Date.now()}`;
      const orderHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
      if (session?.token) orderHeaders.Authorization = `Bearer ${session.token}`;
      const res = await fetch(`${API_BASE}/public/${encodeURIComponent(activeSlug)}/orders`, {
        method: 'POST',
        headers: orderHeaders,
        body: JSON.stringify({
          customer_name: session?.name || (isDineInTable ? `Table ${cleanTableLabel} Guest` : 'Guest Customer'),
          customer_phone: phoneDigits,
          table_label: isDineInTable ? cleanTableLabel : null,
          source: 'WEB',
          lines: backendLines,
          pay_online: false,
          payment_method: isDineInTable ? 'DINE_IN' : paymentMethod,
          upi_ref: isDineInTable ? '' : upiRef.trim(),
          customer_lat: isDineInTable ? null : (customerCoords?.lat ?? null),
          customer_lng: isDineInTable ? null : (customerCoords?.lng ?? null),
          delivery_address: isDineInTable ? `Dine-In · ${cleanTableLabel}` : deliveryAddress.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setCheckoutError(typeof data?.detail === 'string' ? data.detail : 'Unable to place order right now.');
        return;
      }
      if (data?.order_id) {
        createdOrderId = String(data.order_id);
        setTrackedOrderId(createdOrderId);
        try {
          localStorage.setItem(activeOrderKey, createdOrderId);
        } catch {
          // ignore
        }
      }
      setOrderAddedToTab(Boolean(data?.running_tab));
      const nextProfile = recordCustomerOrder(profile, {
        id: createdOrderId,
        cafeSlug: activeSlug,
        cafeName: cafeDisplayName,
        createdAt: new Date().toISOString(),
        status: 'PENDING_ACCEPT',
        paymentMethod: isDineInTable ? 'DINE_IN' : paymentMethod,
        total: Number(data?.total) || grandTotal,
        address: deliveryAddress.trim(),
        phone: phoneDigits,
        items: cart.map((c) => ({ slug: c.slug, name: c.name, price: c.price, qty: c.qty, image: c.image })),
      }, profileUserKey);
      setProfile(nextProfile);
      syncCustomerProfileToCloud(nextProfile);
      setOrderPlacedMethod(paymentMethod);
      clearCart();
      setOrderPlaced(true);
    } catch {
      setCheckoutError('Unable to reach the cafe server. Please check your internet and try again.');
    } finally {
      setSubmittingOrder(false);
    }
  };

  const userInitial = (session?.name?.trim()?.[0] || 'G').toUpperCase();

  return (
    <div className="min-h-screen bg-[#FAF6EC] text-[#2B1B12] pb-36">
      {/* Zomato / Swiggy-Inspired Sticky App Header */}
      <header className="sticky top-0 z-30 bg-gradient-to-b from-[#FAF6EC] via-[#FAF6EC]/95 to-[#FAF6EC]/90 backdrop-blur-md border-b border-[#E3D5BE]/80">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 pt-3 pb-3 space-y-3">
          {/* Row 1: Location / Table selector (Left) + Veg Toggle & Avatar (Right) */}
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => {
                if (!isDineInTable) {
                  setAccountTab('addresses');
                  setAccountOpen(true);
                }
              }}
              className="flex items-start gap-2 min-w-0 text-left group cursor-pointer"
            >
              <span className="w-8 h-8 rounded-full bg-[#6E1414] text-white flex items-center justify-center shrink-0 mt-0.5 shadow-sm">
                <MapPin className="w-4 h-4" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1 font-sans font-extrabold text-[16px] text-[#2B1B12] leading-tight">
                  <span className="truncate">
                    {isDineInTable
                      ? `Table ${cleanTableLabel}`
                      : defaultAddr
                        ? defaultAddr.label
                        : customerCoords
                          ? 'Current Location'
                          : 'Set Location'}
                  </span>
                  {!isDineInTable && <ChevronDown className="w-4 h-4 text-[#6B584C] shrink-0" />}
                </div>
                <p className="text-[12px] text-[#6B584C] truncate max-w-[215px] sm:max-w-md">
                  {isDineInTable
                    ? `${cafeDisplayName} · In-Cafe Dine-In`
                    : defaultAddr?.address
                      ? defaultAddr.address
                      : `${cafeDisplayName}${distanceKm !== null ? ` · ${distanceKm.toFixed(1)} km away` : ''}`}
                </p>
              </div>
            </button>

            <div className="flex items-center gap-2 shrink-0">
              {/* Veg Mode Toggle */}
              <button
                type="button"
                onClick={() => setVegOnly((v) => !v)}
                aria-pressed={vegOnly}
                className={`h-9 px-2.5 rounded-full border text-[11px] font-extrabold uppercase tracking-wide inline-flex items-center gap-1.5 transition-colors cursor-pointer ${vegOnly
                  ? 'bg-[#EAF5EE] border-[#256044] text-[#256044]'
                  : 'bg-white border-[#E3D5BE] text-[#6B584C]'
                  }`}
              >
                <span className={`w-2.5 h-2.5 rounded-full ${vegOnly ? 'bg-[#256044]' : 'bg-[#D0C3AE]'}`} />
                <span>Veg</span>
              </button>

              {/* Desktop Cart Pill */}
              <button
                type="button"
                onClick={() => setCartOpen(true)}
                className="hidden sm:inline-flex h-9 px-3.5 rounded-full bg-[#6E1414] hover:bg-[#550E0E] text-white text-[12px] font-bold items-center gap-1.5 cursor-pointer"
              >
                <ShoppingBag className="w-3.5 h-3.5" />
                <span>Cart ({totalItems})</span>
              </button>

              {/* Circular User Avatar (Opens Profile & Orders) */}
              <button
                type="button"
                onClick={() => { setAccountTab('profile'); setAccountOpen(true); }}
                aria-label="Open profile and orders"
                className="w-9 h-9 rounded-full bg-[#6E1414] text-white font-bold text-[14px] flex items-center justify-center shadow-sm ring-2 ring-[#E3D5BE] cursor-pointer"
              >
                {userInitial}
              </button>
            </div>
          </div>

          {/* Row 2: Sleek Rounded Search Bar */}
          <div className="relative">
            <Search className="w-4 h-4 text-[#6E1414] absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={`Search dishes at ${cafeDisplayName}…`}
              className="w-full h-11 pl-10 pr-4 rounded-2xl bg-white border border-[#E3D5BE] shadow-xs text-[14px] focus:outline-none focus:border-[#6E1414]"
            />
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 pt-4 space-y-5">
        {/* Live Customer Order Progress Bar & Table Running Tab Banner */}
        {liveOrder && (
          (() => {
            const st = String(liveOrder.status || '').toUpperCase();
            const kst = String(liveOrder.kot_status || '').toUpperCase();
            const isRejected = st === 'REJECTED' || st === 'CANCELLED';
            const isDone = st === 'PAID' || st === 'BILLED';
            const stepIndex = isRejected
              ? -1
              : isDone
                ? 3
                : kst === 'READY' || kst === 'SERVED'
                  ? 2
                  : st === 'RUNNING' || kst === 'PREPARING' || kst === 'PENDING'
                    ? 1
                    : 0;
            const steps = ['Order Placed', 'Preparing', 'Ready', 'Completed'];
            const statusHeadline = isRejected
              ? 'Order was declined by the cafe'
              : stepIndex === 3
                ? 'Order Completed — Thank you!'
                : stepIndex === 2
                  ? liveOrder.table_label
                    ? `Ready! Being served to Table ${liveOrder.table_label}`
                    : 'Your order is Ready!'
                  : stepIndex === 1
                    ? 'Accepted · Kitchen is preparing your food'
                    : 'Waiting for cafe confirmation…';

            return (
              <div className="bg-white rounded-2xl border-2 border-[#6E1414]/25 p-4 shadow-sm space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`w-2.5 h-2.5 rounded-full ${isRejected ? 'bg-[#AD3030]' : isDone ? 'bg-[#256044]' : 'bg-[#6E1414] animate-pulse'}`} />
                      <span className="font-bold text-[14px] text-[#2B1B12]">{statusHeadline}</span>
                      {liveOrder.table_label && !isDone && !isRejected && (
                        <span className="px-2 py-0.5 rounded-full bg-[#FDF4E7] border border-[#6E1414]/30 text-[#6E1414] text-[11px] font-bold">
                          Table {liveOrder.table_label} Running Tab
                        </span>
                      )}
                    </div>
                    <p className="text-[12px] text-[#6B584C] mt-0.5">
                      {(liveOrder.items || []).map((i) => `${i.qty}× ${i.name}`).join(', ')} · <b>₹{Math.round(liveOrder.total)}</b>
                      {orderAddedToTab && liveOrder.table_label ? ' · Added to your running tab' : ''}
                    </p>
                  </div>
                  {(isDone || isRejected) && (
                    <button
                      type="button"
                      onClick={() => {
                        setTrackedOrderId(null);
                        setLiveOrder(null);
                        try {
                          localStorage.removeItem(activeOrderKey);
                        } catch {
                          // ignore
                        }
                      }}
                      aria-label="Dismiss order tracker"
                      className="p-1 text-[#6B584C] hover:text-[#2B1B12] cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                {!isRejected && (
                  <div className="grid grid-cols-4 gap-1.5 pt-1">
                    {steps.map((label, idx) => {
                      const active = idx <= stepIndex;
                      return (
                        <div key={label} className="space-y-1">
                          <div className="h-1.5 rounded-full bg-[#E3D5BE] overflow-hidden">
                            <motion.div
                              className="h-full rounded-full bg-[#256044]"
                              initial={{ width: 0 }}
                              animate={{ width: active ? '100%' : '0%' }}
                              transition={{ duration: 0.6, ease: 'easeOut', delay: idx * 0.12 }}
                            />
                          </div>
                          <div
                            className={`text-[10px] sm:text-[11px] font-semibold truncate ${active ? 'text-[#256044]' : 'text-[#6B584C]'
                              }`}
                          >
                            {label}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {isDineInTable && !isDone && !isRejected && (
                  <p className="text-[11px] text-[#6B584C] bg-[#FAF6EC] rounded-lg px-3 py-1.5">
                    Want more dishes? Just add them to your cart and place again — they&apos;ll be added to your <b>Table {cleanTableLabel} running tab</b> automatically.
                  </p>
                )}
              </div>
            );
          })()
        )}

        {/* Category Pills */}
        {loadingMenu ? (
          <div className="flex gap-2 overflow-hidden pb-1">
            {[56, 88, 76, 96, 72].map((w, i) => (
              <div
                key={i}
                style={{ width: w }}
                className="h-9 rounded-full bg-[#EFE5D1] animate-pulse shrink-0"
              />
            ))}
          </div>
        ) : (
          <div className="flex gap-2 overflow-x-auto pb-1 no-scrollbar">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setSelectedCategory(cat)}
                className={`relative h-9 px-4 rounded-full text-[13px] font-semibold whitespace-nowrap cursor-pointer active:scale-95 transition-transform ${selectedCategory === cat
                  ? 'text-white'
                  : 'bg-white border border-[#E3D5BE] text-[#6B584C] hover:text-[#2B1B12]'
                  }`}
              >
                {selectedCategory === cat && (
                  <motion.span
                    layoutId="cat-pill"
                    className="absolute inset-0 rounded-full bg-[#6E1414] shadow-md"
                    transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                  />
                )}
                <span className="relative z-10">{cat}</span>
              </button>
            ))}
          </div>
        )}

        {/* Menu Grid */}
        {cafeNotFound ? (
          <div className="bg-white rounded-2xl border border-[#E3D5BE] p-10 text-center space-y-3">
            <h2 className="font-serif text-2xl font-bold text-[#2B1B12]">Cafe not found</h2>
            <p className="text-[14px] text-[#6B584C]">
              We couldn&apos;t find an active menu for <code>/{activeSlug}</code>.
            </p>
            <a
              href="#/menu"
              className="inline-flex h-10 px-5 rounded-xl bg-[#6E1414] text-white text-[13px] font-bold items-center"
            >
              Browse Urban Crave Menu
            </a>
          </div>
        ) : loadingMenu ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {Array.from({ length: 6 }).map((_, i) => (
              <div
                key={i}
                className="bg-white rounded-2xl border border-[#E3D5BE] p-4 flex flex-col justify-between gap-4 shadow-sm animate-pulse"
              >
                <div className="flex gap-4">
                  <div className="w-24 h-24 rounded-2xl bg-[#F2E9D8] shrink-0" />
                  <div className="flex-1 space-y-2.5 pt-1">
                    <div className="h-3 w-20 rounded bg-[#F2E9D8]" />
                    <div className="h-4 w-3/4 rounded bg-[#EFE5D1]" />
                    <div className="h-3 w-full rounded bg-[#F2E9D8]" />
                  </div>
                </div>
                <div className="flex items-center justify-between pt-2 border-t border-[#F2E9D8]">
                  <div className="h-6 w-14 rounded bg-[#EFE5D1]" />
                  <div className="h-9 w-20 rounded-full bg-[#F2E9D8]" />
                </div>
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="bg-white rounded-2xl border border-[#E3D5BE] p-10 text-center text-[14px] text-[#6B584C]">
            No menu items published for {cafeDisplayName} yet.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {filtered.map((item, idx) => {
              const inCart = cart.find((c) => c.slug === item.slug);
              return (
                <motion.div
                  key={item.slug}
                  initial={{ opacity: 0, y: 18 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.35, delay: Math.min(idx, 8) * 0.04, ease: 'easeOut' }}
                  whileHover={{ y: -3 }}
                  className={`bg-white rounded-2xl border p-4 flex flex-col justify-between gap-4 shadow-sm hover:shadow-lg transition-[box-shadow,border-color] duration-200 ${inCart ? 'border-[#6E1414]/60' : 'border-[#E3D5BE]'}`}
                >
                  <div className="flex gap-4">
                    {item.image && (
                      <img
                        src={item.image}
                        alt={item.name}
                        loading="lazy"
                        className="w-24 h-24 rounded-2xl object-cover bg-[#FAF6EC] border border-[#E3D5BE]/70 shrink-0 shadow-sm"
                      />
                    )}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`w-3 h-3 rounded-sm border flex items-center justify-center ${item.isVeg ? 'border-emerald-600' : 'border-red-600'
                            }`}
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${item.isVeg ? 'bg-emerald-600' : 'bg-red-600'
                              }`}
                          />
                        </span>
                        <span className="text-[11px] font-bold uppercase tracking-wider text-[#B88635]">
                          {item.category}
                        </span>
                      </div>
                      <h3 className="font-serif text-[17px] font-bold text-[#2B1B12] leading-snug">
                        {item.name}
                      </h3>
                      <p className="text-[12px] text-[#6B584C] line-clamp-2">{item.desc}</p>
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-2 border-t border-[#F2E9D8]">
                    <span className="font-serif text-[20px] font-bold text-[#6E1414] tabular-nums">
                      ₹{item.price}
                    </span>

                    {inCart ? (
                      <motion.div
                        key="stepper"
                        initial={{ scale: 0.8, opacity: 0 }}
                        animate={{ scale: 1, opacity: 1 }}
                        transition={{ type: 'spring', stiffness: 500, damping: 26 }}
                        className="inline-flex items-center gap-2 bg-[#6E1414] rounded-full px-2 h-9 shadow-md"
                      >
                        <button
                          type="button"
                          onClick={() => updateQty(item, -1)}
                          aria-label={`Remove one ${item.name}`}
                          className="w-6 h-6 rounded-full flex items-center justify-center text-white hover:bg-white/20 active:scale-90 transition-transform"
                        >
                          <Minus className="w-3.5 h-3.5" />
                        </button>
                        <motion.span
                          key={inCart.qty}
                          initial={{ scale: 0.75, opacity: 0.6 }}
                          animate={{ scale: 1, opacity: 1 }}
                          transition={{ duration: 0.14 }}
                          className="w-5 text-center font-bold text-[14px] text-white tabular-nums"
                        >
                          {inCart.qty}
                        </motion.span>
                        <button
                          type="button"
                          onClick={() => updateQty(item, 1)}
                          aria-label={`Add one ${item.name}`}
                          className="w-6 h-6 rounded-full flex items-center justify-center text-white hover:bg-white/20 active:scale-90 transition-transform"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </motion.div>
                    ) : (
                      <motion.button
                        key="add"
                        whileTap={{ scale: 0.9 }}
                        type="button"
                        onClick={() => updateQty(item, 1)}
                        className="h-9 px-5 rounded-full bg-white border-2 border-[#6E1414] text-[#6E1414] hover:bg-[#6E1414] hover:text-white text-[13px] font-extrabold uppercase tracking-wide inline-flex items-center gap-1 cursor-pointer transition-colors shadow-sm"
                      >
                        Add
                        <Plus className="w-3.5 h-3.5" />
                      </motion.button>
                    )}
                  </div>
                </motion.div>
              );
            })}
          </div>
        )}

        {/* FSSAI & Legal Compliance Footer */}
        <footer className="mt-10 pt-6 pb-24 border-t border-[#E3D5BE] text-center space-y-2 text-[12px] text-[#6B584C]">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white border border-[#E3D5BE] text-[11px] font-semibold text-[#2B1B12]">
            <span className="font-bold text-[#6E1414]">FSSAI</span>
            <span>State Lic. No. 13625008000330</span>
          </div>
          <p className="text-[11px] text-[#6B584C]">
            M/S. Urban Crave · Near Vivekananda Statue, Hyd Road, Nalgonda, Telangana 508001
          </p>
          <div className="flex items-center justify-center gap-4 text-[11px] font-semibold">
            <a href="#/privacy" className="text-[#6E1414] hover:underline">Privacy Policy</a>
            <span>·</span>
            <a href="#/terms" className="text-[#6E1414] hover:underline">Terms</a>
            <span>·</span>
            <a href="#/cookies" className="text-[#6E1414] hover:underline">Cookies</a>
          </div>
        </footer>
      </main>

      {/* Floating View Cart Pill (positioned above bottom nav) */}
      <AnimatePresence>
        {totalItems > 0 && !cartOpen && (
          <motion.div
            key="cart-bar"
            initial={{ y: 90, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 90, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 380, damping: 30 }}
            className="fixed bottom-20 left-4 right-4 z-30 max-w-md mx-auto"
          >
            <button
              type="button"
              onClick={() => setCartOpen(true)}
              className="w-full h-14 px-4 rounded-2xl bg-[#6E1414] hover:bg-[#550E0E] active:scale-[0.98] transition-transform text-white shadow-2xl flex items-center justify-between cursor-pointer"
            >
              <div className="flex items-center gap-3">
                <span className="w-8 h-8 rounded-full bg-white/15 flex items-center justify-center font-bold text-[13px] tabular-nums">
                  {totalItems}
                </span>
                <div className="text-left">
                  <div className="text-[13px] font-bold leading-tight">
                    View Cart · {totalItems} {totalItems === 1 ? 'item' : 'items'}
                  </div>
                  <div className="text-[11px] text-white/80">
                    {isDineInTable ? `Table ${cleanTableLabel}` : 'Incl. GST & charges'}
                  </div>
                </div>
              </div>
              <div className="font-serif text-[18px] font-bold tabular-nums">₹{grandTotal} →</div>
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Zomato-Style Floating Bottom Pill Navigation */}
      <nav
        aria-label="Customer navigation"
        className="fixed bottom-3 left-4 right-4 z-30 max-w-sm mx-auto bg-white/95 backdrop-blur-md border border-[#E3D5BE] rounded-full shadow-lg p-1.5 grid grid-cols-3 gap-1"
      >
        <button
          type="button"
          onClick={() => { setAccountOpen(false); setCartOpen(false); }}
          className={`h-10 rounded-full text-[12px] font-bold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${!accountOpen && !cartOpen ? 'bg-[#2B1B12] text-white shadow-xs' : 'text-[#6B584C] hover:text-[#2B1B12]'
            }`}
        >
          <UtensilsCrossed className="w-3.5 h-3.5" />
          <span>Menu</span>
        </button>
        <button
          type="button"
          onClick={() => { setCartOpen(false); setAccountTab('orders'); setAccountOpen(true); }}
          className={`h-10 rounded-full text-[12px] font-bold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${accountOpen && accountTab === 'orders' ? 'bg-[#2B1B12] text-white shadow-xs' : 'text-[#6B584C] hover:text-[#2B1B12]'
            }`}
        >
          <Clock className="w-3.5 h-3.5" />
          <span>History</span>
        </button>
        <button
          type="button"
          onClick={() => { setCartOpen(false); setAccountTab('profile'); setAccountOpen(true); }}
          className={`h-10 rounded-full text-[12px] font-bold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${accountOpen && accountTab !== 'orders' ? 'bg-[#2B1B12] text-white shadow-xs' : 'text-[#6B584C] hover:text-[#2B1B12]'
            }`}
        >
          <UserIcon className="w-3.5 h-3.5" />
          <span>Profile</span>
        </button>
      </nav>

      {/* Slide-Over Cart Drawer */}
      <AnimatePresence>
        {cartOpen && (
          <motion.div
            key="cart-drawer"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="fixed inset-0 z-50 bg-[#2B1B12]/60 backdrop-blur-sm flex items-end justify-center"
            onClick={() => setCartOpen(false)}
          >
            <motion.div
              initial={{ y: '100%' }}
              animate={{ y: 0 }}
              exit={{ y: '100%' }}
              transition={{ type: 'spring', stiffness: 320, damping: 34 }}
              drag="y"
              dragConstraints={{ top: 0, bottom: 0 }}
              dragElastic={{ top: 0, bottom: 0.5 }}
              onDragEnd={(_, info) => { if (info.offset.y > 120) setCartOpen(false); }}
              className="w-full max-w-lg max-h-[94vh] bg-[#FDF8EE] rounded-t-[28px] flex flex-col shadow-2xl overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Maroon ticket header */}
              <div className="relative bg-gradient-to-br from-[#6E1414] to-[#4A0D0D] text-white px-5 pt-3 pb-5 shrink-0">
                <div className="w-10 h-1 rounded-full bg-white/35 mx-auto mb-3" />
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="w-11 h-11 rounded-2xl bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
                      <ShoppingBag className="w-5 h-5 text-[#D4AF63]" />
                    </span>
                    <div className="min-w-0">
                      <h2 className="font-serif text-[20px] font-bold leading-tight">Your Basket</h2>
                      <p className="text-[12px] text-white/70 truncate">
                        {cafeDisplayName} · {totalItems} {totalItems === 1 ? 'item' : 'items'}
                        {isDineInTable ? ` · Table ${cleanTableLabel}` : ''}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setCartOpen(false)}
                    aria-label="Close cart"
                    className="w-9 h-9 rounded-full bg-white/15 hover:bg-white/25 flex items-center justify-center shrink-0 active:scale-90 transition"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
                {/* ticket notches */}
                <span className="absolute -bottom-3 -left-3 w-6 h-6 rounded-full bg-[#FDF8EE]" />
                <span className="absolute -bottom-3 -right-3 w-6 h-6 rounded-full bg-[#FDF8EE]" />
              </div>

              <div className="overflow-y-auto px-5 pt-5 pb-2 shrink min-h-[120px]">
                <div className="space-y-0">
                  {orderPlaced ? (
                    <div className="py-12 text-center space-y-3">
                      <motion.div
                        initial={{ scale: 0, rotate: -90 }}
                        animate={{ scale: [0, 1.25, 1], rotate: 0 }}
                        transition={{ duration: 0.6, ease: 'easeOut' }}
                        className="w-16 h-16 rounded-full bg-[#256044] text-white mx-auto flex items-center justify-center shadow-lg ring-8 ring-emerald-100"
                      >
                        <Check className="w-8 h-8" strokeWidth={3} />
                      </motion.div>
                      <h3 className="font-serif text-[22px] font-bold text-[#2B1B12]">
                        {isDineInTable
                          ? `Order Sent to Cashier · ${cleanTableLabel}`
                          : orderPlacedMethod === 'COD'
                            ? 'Order Sent · Awaiting Call Confirmation'
                            : 'Order Sent to Cafe!'}
                      </h3>
                      <p className="text-[14px] text-[#6B584C]">
                        {isDineInTable
                          ? `Our cashier at ${cafeDisplayName} has received your ${cleanTableLabel} order and will confirm & fire it to the kitchen right away.`
                          : orderPlacedMethod === 'COD'
                            ? `Our cashier at ${cafeDisplayName} will call you shortly to confirm your Cash on Delivery order before starting preparation.`
                            : `Your ${cafeDisplayName} UPI order has been sent directly to the counter & kitchen.`}
                      </p>
                      <button
                        type="button"
                        onClick={() => { setOrderPlaced(false); setCartOpen(false); }}
                        className="h-11 px-6 rounded-xl bg-[#6E1414] text-white font-semibold text-[14px]"
                      >
                        Continue Browsing
                      </button>
                    </div>
                  ) : cart.length === 0 ? (
                    <div className="py-16 text-center text-[#6B584C] space-y-2">
                      <ShoppingBag className="w-10 h-10 mx-auto opacity-30" />
                      <p className="text-[15px] font-semibold">Your cart is empty</p>
                      <p className="text-[13px]">Tap “+ Add” on any dish to start your order.</p>
                    </div>
                  ) : (
                    <AnimatePresence initial={false}>
                      {cart.map((c) => (
                        <motion.div
                          key={c.slug}
                          layout
                          initial={{ opacity: 0, x: 30 }}
                          animate={{ opacity: 1, x: 0 }}
                          exit={{ opacity: 0, x: -40, height: 0, marginTop: 0, paddingTop: 0, paddingBottom: 0 }}
                          transition={{ duration: 0.22 }}
                          className="flex items-center gap-3 py-3.5 border-b border-dashed border-[#D9C9AC] last:border-b-0"
                        >
                          {c.image ? (
                            <img
                              src={c.image}
                              alt={c.name}
                              className="w-14 h-14 rounded-2xl object-cover bg-white border border-[#E3D5BE] shrink-0 shadow-sm"
                            />
                          ) : (
                            <span className="w-14 h-14 rounded-2xl bg-[#F2E9D8] shrink-0 flex items-center justify-center">
                              <UtensilsCrossed className="w-5 h-5 text-[#B88635]" />
                            </span>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="font-serif font-bold text-[15px] text-[#2B1B12] leading-snug truncate">{c.name}</div>
                            <div className="text-[12px] text-[#6B584C] tabular-nums">₹{c.price} each</div>
                          </div>
                          <div className="flex flex-col items-end gap-1.5">
                            <div className="inline-flex items-center h-8 rounded-full bg-[#6E1414]/10 border border-[#6E1414]/25 px-1">
                              <button
                                type="button"
                                onClick={() => updateQty({ ...c, category: '', desc: '', isVeg: true }, -1)}
                                aria-label={`Remove one ${c.name}`}
                                className="w-6 h-6 rounded-full flex items-center justify-center text-[#6E1414] hover:bg-[#6E1414]/15 active:scale-90 transition"
                              >
                                <Minus className="w-3.5 h-3.5" />
                              </button>
                              <span className="w-6 text-center font-extrabold text-[13px] text-[#6E1414] tabular-nums">{c.qty}</span>
                              <button
                                type="button"
                                onClick={() => updateQty({ ...c, category: '', desc: '', isVeg: true }, 1)}
                                aria-label={`Add one ${c.name}`}
                                className="w-6 h-6 rounded-full flex items-center justify-center text-[#6E1414] hover:bg-[#6E1414]/15 active:scale-90 transition"
                              >
                                <Plus className="w-3.5 h-3.5" />
                              </button>
                            </div>
                            <span className="font-serif font-bold text-[14px] text-[#2B1B12] tabular-nums">₹{c.price * c.qty}</span>
                          </div>
                        </motion.div>
                      ))}
                    </AnimatePresence>
                  )}
                </div>
              </div>

              {cart.length > 0 && !orderPlaced && (
                <div className="p-4 sm:p-5 bg-[#FDF8EE] border-t border-dashed border-[#D9C9AC] space-y-3 max-h-[58vh] overflow-y-auto shadow-[0_-12px_24px_-12px_rgba(43,27,18,0.18)]">
                  {isDineInTable ? (
                    <div className="p-3 rounded-xl bg-white border border-[#6E1414]/35 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] font-bold uppercase tracking-wider text-[#6E1414]">
                          Dine-In Table Order · {cleanTableLabel}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-[#EAF5EE] text-[#256044] text-[11px] font-bold">
                          In-Cafe QR
                        </span>
                      </div>
                      <p className="text-[12px] text-[#6B584C]">
                        Your items will go straight to the cashier for confirmation and then to the kitchen (KOT). Pay at the counter or table when done.
                      </p>
                      <input
                        type="tel"
                        value={customerPhone}
                        onChange={(e) => setCustomerPhone(e.target.value)}
                        placeholder="Mobile number (optional — for bill / WhatsApp)"
                        className="w-full h-9 px-3 rounded-lg border border-[#E3D5BE] text-[13px] focus:outline-none focus:border-[#6E1414]"
                      />
                    </div>
                  ) : (
                    <>
                      {/* Mandatory Delivery Location & Radius Check */}
                      <div className="p-3 rounded-xl bg-white border border-[#E3D5BE] space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[12px] font-bold uppercase tracking-wider text-[#2B1B12] inline-flex items-center gap-1.5">
                            <MapPin className="w-3.5 h-3.5 text-[#6E1414]" />
                            Delivery Location {deliveryCfg.require_location ? '(Required)' : ''}
                          </span>
                          <button
                            type="button"
                            onClick={handleDetectCustomerLocation}
                            disabled={locating}
                            className="h-8 px-2.5 rounded-lg bg-[#FDF4E7] border border-[#E3D5BE] text-[12px] font-bold text-[#6E1414] hover:bg-[#F5E6CC] inline-flex items-center gap-1 cursor-pointer"
                          >
                            <LocateFixed className="w-3.5 h-3.5" />
                            <span>{locating ? 'Locating…' : customerCoords ? 'Update GPS' : 'Detect Location'}</span>
                          </button>
                        </div>

                        {locationError && (
                          <div className="text-[12px] text-[#AD3030] font-medium">{locationError}</div>
                        )}

                        {customerCoords ? (
                          isOutOfRange ? (
                            <div className="p-2 rounded-lg bg-[#FDECEC] border border-[#AD3030]/30 text-[12px] text-[#AD3030] font-semibold">
                              Outside delivery range — you are {distanceKm?.toFixed(1)} km away. {cafeDisplayName} delivers within {deliveryCfg.radius_km} km only.
                            </div>
                          ) : (
                            <div className="p-2 rounded-lg bg-[#EAF5EE] border border-[#256044]/25 text-[12px] text-[#256044] font-semibold">
                              {distanceKm !== null
                                ? `Within delivery zone (${distanceKm.toFixed(1)} km away · max ${deliveryCfg.radius_km} km)`
                                : `Location verified (${customerCoords.lat.toFixed(4)}, ${customerCoords.lng.toFixed(4)})`}
                            </div>
                          )
                        ) : (
                          <div className="text-[12px] text-[#6B584C]">
                            Tap <b>Detect Location</b> to confirm you are within {deliveryCfg.radius_km} km of {cafeDisplayName}.
                          </div>
                        )}

                        <input
                          type="tel"
                          required
                          value={customerPhone}
                          onChange={(e) => { setCustomerPhone(e.target.value); setCheckoutError(''); }}
                          placeholder="Mobile number (required for delivery / COD call)"
                          className="w-full h-9 px-3 rounded-lg border border-[#E3D5BE] text-[13px] focus:outline-none focus:border-[#6E1414]"
                        />
                        <input
                          type="text"
                          value={deliveryAddress}
                          onChange={(e) => setDeliveryAddress(e.target.value)}
                          placeholder="Flat / Street / Landmark"
                          className="w-full h-9 px-3 rounded-lg border border-[#E3D5BE] text-[13px] focus:outline-none focus:border-[#6E1414]"
                        />
                      </div>

                      {/* Payment Method: Direct UPI vs Cash on Delivery */}
                      <div className="p-3 rounded-xl bg-white border border-[#E3D5BE] space-y-2.5">
                        <div className="text-[12px] font-bold uppercase tracking-wider text-[#2B1B12]">
                          Payment Method
                        </div>
                        <div className={`grid gap-2 ${allowCod ? 'grid-cols-2' : 'grid-cols-1'}`}>
                          <button
                            type="button"
                            onClick={() => setPaymentMethod('UPI')}
                            className={`h-10 px-3 rounded-lg border text-[12px] font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer ${paymentMethod === 'UPI'
                              ? 'bg-[#6E1414] text-white border-[#6E1414]'
                              : 'bg-[#FAF6EC] text-[#2B1B12] border-[#E3D5BE]'
                              }`}
                          >
                            <Smartphone className="w-3.5 h-3.5" />
                            UPI Direct
                          </button>
                          {allowCod && (
                            <button
                              type="button"
                              onClick={() => setPaymentMethod('COD')}
                              className={`h-10 px-3 rounded-lg border text-[12px] font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer ${paymentMethod === 'COD'
                                ? 'bg-[#6E1414] text-white border-[#6E1414]'
                                : 'bg-[#FAF6EC] text-[#2B1B12] border-[#E3D5BE]'
                                }`}
                            >
                              <Banknote className="w-3.5 h-3.5" />
                              Cash on Delivery
                            </button>
                          )}
                        </div>

                        {paymentMethod === 'UPI' ? (
                          ownerUpiId ? (
                            <div className="p-2.5 rounded-lg bg-[#FAF6EC] border border-[#E3D5BE] space-y-2">
                              <div className="flex items-center justify-between gap-2 text-[12px]">
                                <span className="text-[#6B584C]">Pay directly to UPI ID:</span>
                                <b className="font-mono text-[#6E1414] select-all">{ownerUpiId}</b>
                              </div>
                              <div className="flex items-center gap-3">
                                {upiQrDataUrl && (
                                  <img
                                    src={upiQrDataUrl}
                                    alt="UPI QR Code"
                                    className="w-24 h-24 rounded-lg border border-[#E3D5BE] bg-white p-1 shrink-0"
                                  />
                                )}
                                <div className="flex-1 space-y-1.5">
                                  <a
                                    href={upiPayUri}
                                    className="w-full h-9 px-3 rounded-lg bg-[#256044] hover:bg-[#1C4B35] text-white text-[12px] font-bold inline-flex items-center justify-center gap-1.5"
                                  >
                                    <QrCode className="w-3.5 h-3.5" />
                                    Pay ₹{grandTotal} in UPI App
                                  </a>
                                  <input
                                    type="text"
                                    value={upiRef}
                                    onChange={(e) => setUpiRef(e.target.value)}
                                    placeholder="UPI Ref / UTR (optional)"
                                    className="w-full h-8 px-2.5 rounded border border-[#E3D5BE] bg-white text-[12px]"
                                  />
                                </div>
                              </div>
                            </div>
                          ) : (
                            <div className="text-[12px] text-[#825400] bg-[#FFF2D1] p-2 rounded-lg">
                              Cafe UPI ID not set yet — owner can add it in Owner Dashboard settings.
                            </div>
                          )
                        ) : (
                          <div className="p-2.5 rounded-lg bg-[#FFF2D1] border border-[#825400]/25 text-[12px] text-[#825400] flex items-start gap-2">
                            <Phone className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span>
                              <b>Cash on Delivery:</b> Cashier will call <b>{customerPhone || 'your number'}</b> to confirm your order before kitchen preparation starts.
                            </span>
                          </div>
                        )}
                      </div>
                    </>
                  )}

                  {/* Detailed Order Pre-Check Summary */}
                  <div className="space-y-1.5 text-[13px] bg-white p-4 rounded-2xl border border-dashed border-[#B88635]/60 shadow-sm">
                    <div className="text-[11px] font-bold uppercase tracking-[0.18em] text-[#B88635] pb-1 text-center">
                      — Bill Details —
                    </div>
                    <div className="flex justify-between text-[#6B584C]">
                      <span>Items Subtotal ({totalItems})</span>
                      <span className="tabular-nums">₹{subtotal}</span>
                    </div>
                    <div className="flex justify-between text-[#6B584C]">
                      <span>GST (5%)</span>
                      <span className="tabular-nums">₹{gst}</span>
                    </div>
                    {(rawDeliveryCharge > 0 || deliveryPerKm > 0 || freeAbove > 0) && (
                      <div className="flex justify-between text-[#6B584C]">
                        <span>
                          Delivery Charge
                          {distanceKm !== null && deliveryPerKm > 0 ? ` (${distanceKm.toFixed(1)} km)` : ''}
                        </span>
                        <span className="tabular-nums font-semibold">
                          {deliveryFee === 0 ? <span className="text-[#256044]">FREE</span> : `₹${deliveryFee}`}
                        </span>
                      </div>
                    )}
                    {extraFee > 0 && (
                      <div className="flex justify-between text-[#6B584C]">
                        <span>{extraFeeLabel}</span>
                        <span className="tabular-nums">₹{extraFee}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-[16px] font-bold text-[#2B1B12] pt-1.5 border-t border-[#E3D5BE]">
                      <span>Grand Total ({isDineInTable ? `Table ${cleanTableLabel}` : paymentMethod})</span>
                      <span className="font-serif text-[#6E1414] tabular-nums">₹{grandTotal}</span>
                    </div>
                  </div>

                  {checkoutError && (
                    <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-[12px] text-red-700 font-medium">
                      {checkoutError}
                    </div>
                  )}

                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={clearCart}
                      aria-label="Clear cart"
                      className="h-14 w-14 rounded-2xl border border-[#E3D5BE] bg-white flex items-center justify-center text-[#6B584C] hover:text-red-600 active:scale-90 transition"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      disabled={!canPlaceOrder}
                      onClick={handlePlaceOrder}
                      className="flex-1 h-14 rounded-2xl bg-gradient-to-r from-[#6E1414] to-[#8C1D1D] hover:from-[#550E0E] hover:to-[#6E1414] disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-[15px] cursor-pointer shadow-lg active:scale-[0.98] transition"
                    >
                      {submittingOrder
                        ? 'Sending Order…'
                        : isDineInTable
                          ? `Send ${cleanTableLabel} Order to Cashier · ₹${grandTotal}`
                          : locationMissing
                            ? 'Detect Location to Order'
                            : isOutOfRange
                              ? `Out of ${deliveryCfg.radius_km} km Range`
                              : !phoneValid
                                ? 'Enter 10-Digit Mobile Number'
                                : `Confirm ${paymentMethod} Order · ₹${grandTotal}`}
                    </button>
                  </div>
                </div>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Swiggy/Zomato-Style Customer Account Drawer: Order History | Saved Addresses | Profile */}
      {accountOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex justify-end"
          onClick={() => setAccountOpen(false)}
        >
          <div
            className="w-full max-w-md bg-white h-full flex flex-col shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 bg-[#FAF6EC] border-b border-[#E3D5BE] flex items-center justify-between">
              <div>
                <h2 className="font-serif text-[20px] font-bold text-[#2B1B12]">
                  {session?.name || 'My Account'}
                </h2>
                <p className="text-[12px] text-[#6B584C]">
                  {session?.email || profile.defaultPhone || 'Order history, saved locations & profile'}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {session && (
                  <button
                    type="button"
                    onClick={() => { setAccountOpen(false); onLogout(); }}
                    className="h-8 px-2.5 rounded-lg border border-[#F2C6C6] bg-[#FFF5F5] hover:bg-[#FDECEC] text-[#AD3030] text-[11.5px] font-bold cursor-pointer"
                  >
                    Sign Out
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setAccountOpen(false)}
                  aria-label="Close account drawer"
                  className="w-9 h-9 rounded-lg flex items-center justify-center text-[#6B584C] hover:bg-[#E3D5BE]/50 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* 3 Tabs */}
            <div className="grid grid-cols-3 p-2 bg-[#FAF6EC] border-b border-[#E3D5BE] gap-1">
              <button
                type="button"
                onClick={() => setAccountTab('orders')}
                className={`h-9 rounded-lg text-[12px] font-bold cursor-pointer ${accountTab === 'orders' ? 'bg-[#6E1414] text-white' : 'text-[#6B584C] hover:text-[#2B1B12]'
                  }`}
              >
                Orders ({mergedOrderHistory.length})
              </button>
              <button
                type="button"
                onClick={() => setAccountTab('addresses')}
                className={`h-9 rounded-lg text-[12px] font-bold cursor-pointer ${accountTab === 'addresses' ? 'bg-[#6E1414] text-white' : 'text-[#6B584C] hover:text-[#2B1B12]'
                  }`}
              >
                Addresses ({profile.addresses.length})
              </button>
              <button
                type="button"
                onClick={() => setAccountTab('profile')}
                className={`h-9 rounded-lg text-[12px] font-bold cursor-pointer ${accountTab === 'profile' ? 'bg-[#6E1414] text-white' : 'text-[#6B584C] hover:text-[#2B1B12]'
                  }`}
              >
                Profile
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {accountTab === 'orders' && (
                mergedOrderHistory.length === 0 ? (
                  <div className="py-14 text-center text-[#6B584C] space-y-2">
                    <Clock className="w-10 h-10 mx-auto opacity-30" />
                    <p className="text-[15px] font-semibold">No orders yet</p>
                    <p className="text-[13px]">Your past orders and live order statuses will appear here.</p>
                  </div>
                ) : (
                  mergedOrderHistory.map((ord) => (
                    <div key={ord.id} className="p-4 rounded-xl bg-[#FAF6EC] border border-[#E3D5BE] space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="font-serif font-bold text-[15px] text-[#2B1B12]">{ord.cafeName}</div>
                          <div className="text-[11px] text-[#6B584C]">
                            {new Date(ord.createdAt).toLocaleString()} · {ord.paymentMethod}
                          </div>
                        </div>
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-white border border-[#E3D5BE] text-[#6E1414]">
                          {ord.status === 'PENDING_ACCEPT'
                            ? 'Awaiting Call'
                            : ord.status === 'RUNNING'
                              ? 'Preparing'
                              : ord.status === 'BILLED'
                                ? 'Completed'
                                : ord.status}
                        </span>
                      </div>
                      <div className="text-[12px] text-[#2B1B12]">
                        {ord.items.map((i) => `${i.qty}× ${i.name}`).join(', ')}
                      </div>
                      <div className="flex items-center justify-between pt-2 border-t border-[#E3D5BE]">
                        <span className="font-serif font-bold text-[16px] text-[#6E1414] tabular-nums">
                          ₹{ord.total}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            const nextCart: StorefrontCartEntry[] = ord.items.map((i) => ({
                              slug: i.slug,
                              name: i.name,
                              price: i.price,
                              qty: i.qty,
                              image: i.image,
                            }));
                            saveStorefrontCart(nextCart);
                            setCart(nextCart);
                            setAccountOpen(false);
                            setCartOpen(true);
                          }}
                          className="h-8 px-3 rounded-lg bg-[#6E1414] text-white text-[12px] font-bold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          Reorder
                        </button>
                      </div>
                    </div>
                  ))
                )
              )}

              {accountTab === 'addresses' && (
                <div className="space-y-4">
                  <div className="p-4 rounded-xl bg-[#FAF6EC] border border-[#E3D5BE] space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-[12px] font-bold uppercase tracking-wider text-[#2B1B12]">
                        Save Current GPS Address
                      </span>
                      <button
                        type="button"
                        onClick={handleDetectCustomerLocation}
                        disabled={locating}
                        className="h-8 px-2.5 rounded-lg bg-white border border-[#E3D5BE] text-[12px] font-bold text-[#6E1414] inline-flex items-center gap-1 cursor-pointer"
                      >
                        <LocateFixed className="w-3.5 h-3.5" />
                        {locating ? 'Detecting…' : 'Detect GPS'}
                      </button>
                    </div>
                    <div className="flex gap-2">
                      {(['Home', 'Work', 'Other'] as const).map((lbl) => (
                        <button
                          key={lbl}
                          type="button"
                          onClick={() => setNewAddrLabel(lbl)}
                          className={`flex-1 h-9 rounded-lg border text-[12px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer ${newAddrLabel === lbl
                            ? 'bg-[#6E1414] text-white border-[#6E1414]'
                            : 'bg-white text-[#2B1B12] border-[#E3D5BE]'
                            }`}
                        >
                          {lbl === 'Home' ? <Home className="w-3.5 h-3.5" /> : lbl === 'Work' ? <Briefcase className="w-3.5 h-3.5" /> : <MapPin className="w-3.5 h-3.5" />}
                          {lbl}
                        </button>
                      ))}
                    </div>
                    <input
                      type="text"
                      value={newAddrText}
                      onChange={(e) => setNewAddrText(e.target.value)}
                      placeholder="Flat / House No., Street, Landmark"
                      className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE] bg-white text-[13px]"
                    />
                    <button
                      type="button"
                      disabled={!customerCoords || !newAddrText.trim()}
                      onClick={() => {
                        if (!customerCoords || !newAddrText.trim()) return;
                        const updated = addSavedAddress(profile, {
                          label: newAddrLabel,
                          address: newAddrText.trim(),
                          lat: customerCoords.lat,
                          lng: customerCoords.lng,
                          isDefault: true,
                        }, profileUserKey);
                        setProfile(updated);
                        syncCustomerProfileToCloud(updated);
                        setDeliveryAddress(newAddrText.trim());
                        setNewAddrText('');
                      }}
                      className="w-full h-10 rounded-lg bg-[#6E1414] hover:bg-[#550E0E] disabled:opacity-50 text-white text-[13px] font-bold cursor-pointer"
                    >
                      Save as Default Location
                    </button>
                  </div>

                  {profile.addresses.length === 0 ? (
                    <p className="text-[13px] text-[#6B584C] text-center py-4">
                      No saved addresses yet. Detect GPS above and save Home or Work for 1-tap checkout!
                    </p>
                  ) : (
                    <div className="space-y-2.5">
                      {profile.addresses.map((a) => (
                        <div
                          key={a.id}
                          className={`p-3.5 rounded-xl border space-y-1.5 ${a.isDefault ? 'bg-[#FDF4E7] border-[#6E1414]' : 'bg-white border-[#E3D5BE]'
                            }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-[13px] text-[#2B1B12] inline-flex items-center gap-1.5">
                              <MapPin className="w-3.5 h-3.5 text-[#6E1414]" />
                              {a.label}
                              {a.isDefault && (
                                <span className="px-2 py-0.5 rounded-full bg-[#6E1414] text-white text-[10px]">
                                  Default
                                </span>
                              )}
                            </span>
                            <div className="flex items-center gap-2">
                              {!a.isDefault && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const updated = setDefaultAddressId(profile, a.id, profileUserKey);
                                    setProfile(updated);
                                    syncCustomerProfileToCloud(updated);
                                    setCustomerCoords({ lat: a.lat, lng: a.lng });
                                    setDeliveryAddress(a.address);
                                    saveCustomerLocation(a.lat, a.lng);
                                  }}
                                  className="text-[11px] font-bold text-[#6E1414] hover:underline cursor-pointer"
                                >
                                  Set Default
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  const updated = removeSavedAddress(profile, a.id, profileUserKey);
                                  setProfile(updated);
                                  syncCustomerProfileToCloud(updated);
                                }}
                                className="text-[#6B584C] hover:text-red-600 cursor-pointer"
                                aria-label="Delete address"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                          <p className="text-[12px] text-[#6B584C]">{a.address}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {accountTab === 'profile' && (
                <div className="space-y-4 pb-10">
                  <div className="p-4 rounded-xl bg-[#FAF6EC] border border-[#E3D5BE] space-y-3">
                    <div>
                      <div className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">Name</div>
                      <div className="text-[15px] font-semibold text-[#2B1B12]">{session?.name || 'Guest Customer'}</div>
                    </div>
                    {session?.email && (
                      <div>
                        <div className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">Email</div>
                        <div className="text-[14px] text-[#2B1B12]">{session.email}</div>
                      </div>
                    )}
                    <div className="space-y-1">
                      <label className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                        Default Mobile Number (Auto-fills checkout)
                      </label>
                      <input
                        type="tel"
                        value={customerPhone}
                        onChange={(e) => {
                          setCustomerPhone(e.target.value);
                          const updated = saveCustomerProfile({ ...profile, defaultPhone: e.target.value }, profileUserKey);
                          setProfile(updated);
                          syncCustomerProfileToCloud(updated);
                        }}
                        placeholder="+91 98765 43210"
                        className="w-full h-10 px-3 rounded-lg border border-[#E3D5BE] bg-white text-[14px]"
                      />
                    </div>
                  </div>
                  {session ? (
                    <div className="space-y-3">
                      {/* DPDP Act & Google Play Store Privacy Controls */}
                      <div className="p-4 rounded-xl bg-white border border-[#E3D5BE] space-y-2.5">
                        <div className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                          Privacy &amp; Data (DPDP Act)
                        </div>
                        <p className="text-[12px] text-[#6B584C] leading-relaxed">
                          Download a copy of your personal data or permanently delete your account. Reply <b>STOP</b> on WhatsApp anytime to opt out of WhatsApp updates.
                        </p>
                        {privacyMsg && (
                          <div className="text-[12px] font-medium text-[#6E1414] bg-[#FDF4E7] border border-[#E3D5BE] rounded-lg px-3 py-2">
                            {privacyMsg}
                          </div>
                        )}
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={privacyBusy}
                            onClick={async () => {
                              setPrivacyBusy(true);
                              setPrivacyMsg('');
                              try {
                                const res = await fetch(`${API_BASE}/auth/me/export`, {
                                  headers: { Authorization: `Bearer ${session.token}` },
                                });
                                if (!res.ok) throw new Error('Could not export data right now.');
                                const payload = await res.json();
                                const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
                                const url = URL.createObjectURL(blob);
                                const a = document.createElement('a');
                                a.href = url;
                                a.download = 'urban-crave-my-data.json';
                                a.click();
                                URL.revokeObjectURL(url);
                                setPrivacyMsg('Your data export (JSON) has been downloaded.');
                              } catch (err: any) {
                                setPrivacyMsg(err?.message || 'Unable to export data.');
                              } finally {
                                setPrivacyBusy(false);
                              }
                            }}
                            className="flex-1 h-9 px-3 rounded-lg border border-[#E3D5BE] bg-[#FAF6EC] hover:bg-[#F3E9D7] text-[#2B1B12] font-semibold text-[12px] cursor-pointer disabled:opacity-60"
                          >
                            Download My Data
                          </button>
                          {session.role === 'CUSTOMER' && (
                            <button
                              type="button"
                              disabled={privacyBusy}
                              onClick={() => setConfirmDeleteOpen((v) => !v)}
                              className="flex-1 h-9 px-3 rounded-lg border border-[#F2C6C6] bg-[#FFF5F5] hover:bg-[#FDECEC] text-[#AD3030] font-semibold text-[12px] cursor-pointer disabled:opacity-60"
                            >
                              Delete Account
                            </button>
                          )}
                        </div>
                        {confirmDeleteOpen && session.role === 'CUSTOMER' && (
                          <div className="p-3 rounded-lg bg-[#FFF5F5] border border-[#F2C6C6] space-y-2">
                            <p className="text-[11.5px] text-[#7A1C1C] leading-snug">
                              This permanently deletes your account, phone, email, and saved addresses. Anonymized GST invoice totals are kept as required by Indian tax law.
                            </p>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                disabled={privacyBusy}
                                onClick={async () => {
                                  setPrivacyBusy(true);
                                  setPrivacyMsg('');
                                  try {
                                    const res = await fetch(`${API_BASE}/auth/me`, {
                                      method: 'DELETE',
                                      headers: { Authorization: `Bearer ${session.token}` },
                                    });
                                    const data = await res.json().catch(() => ({}));
                                    if (!res.ok) throw new Error(data?.detail || 'Could not delete account.');
                                    setConfirmDeleteOpen(false);
                                    setAccountOpen(false);
                                    onLogout(true);
                                  } catch (err: any) {
                                    setPrivacyMsg(err?.message || 'Unable to delete account.');
                                  } finally {
                                    setPrivacyBusy(false);
                                  }
                                }}
                                className="flex-1 h-8 rounded-lg bg-[#AD3030] hover:bg-[#8E2424] text-white font-bold text-[12px] cursor-pointer disabled:opacity-60"
                              >
                                {privacyBusy ? 'Deleting…' : 'Confirm Delete'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteOpen(false)}
                                className="px-3 h-8 rounded-lg border border-[#E3D5BE] bg-white text-[#2B1B12] font-semibold text-[12px] cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => { setAccountOpen(false); onLogout(); }}
                        className="w-full h-11 rounded-xl border border-[#E3D5BE] text-[#AD3030] font-bold text-[14px] hover:bg-[#FDECEC] cursor-pointer"
                      >
                        Sign Out
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <a
                        href={`#/login?redirect=${encodeURIComponent(
                          isDineInTable
                            ? `/c/${activeSlug}?table=${encodeURIComponent(cleanTableLabel)}`
                            : isDefaultCafe
                              ? '/menu'
                              : `/c/${activeSlug}`
                        )}&cafe=${encodeURIComponent(activeSlug)}`}
                        className="w-full h-11 rounded-xl bg-[#6E1414] hover:bg-[#550E0E] text-white font-bold text-[14px] inline-flex items-center justify-center transition-colors"
                      >
                        Sign In (WhatsApp OTP / Email / Google)
                      </a>
                      <div className="p-4 rounded-xl bg-white border border-[#E3D5BE] space-y-2.5">
                        <div className="text-[11px] font-bold uppercase tracking-wider text-[#6B584C]">
                          Guest Mode · Privacy &amp; Data
                        </div>
                        <p className="text-[12px] text-[#6B584C] leading-relaxed">
                          You are browsing as a guest (not signed in). Sign in above to manage or delete a registered account, or clear your saved guest data on this device below.
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            clearCart();
                            setCustomerPhone('');
                            const cleared = saveCustomerProfile({ defaultPhone: '', addresses: [], orders: [] }, profileUserKey);
                            setProfile(cleared);
                            setPrivacyMsg('Cleared saved guest phone, addresses, and cart on this device.');
                          }}
                          className="w-full h-9 px-3 rounded-lg border border-[#F2C6C6] bg-[#FFF5F5] hover:bg-[#FDECEC] text-[#AD3030] font-semibold text-[12px] cursor-pointer"
                        >
                          Clear Guest Data on This Device
                        </button>
                        {privacyMsg && (
                          <div className="text-[12px] font-medium text-[#6E1414] bg-[#FDF4E7] border border-[#E3D5BE] rounded-lg px-3 py-2">
                            {privacyMsg}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
