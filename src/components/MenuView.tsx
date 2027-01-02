import { useState, useMemo } from 'react';
import {
  MenuItem,
  Category,
  ModifierGroup,
  Station,
  DEFAULT_STATION_BY_CATEGORY,
  StockChange,
} from '../types';
import { formatCents } from '../storage';
import {
  DISH_IMAGES_BASE_URL,
  PHOTO_LIBRARY,
  normalizeDishImageUrl,
} from '../demoData';
import { STATIONS, stationLabel } from '../lib/stations';
import { getSession, uploadImage } from '../lib/backend';
import { DishImage, StationChip } from './DishImage';
import { Modal } from './Modal';
import {
  Plus,
  Search,
  Pencil,
  Archive,
  Check,
  X,
  Layers,
  Sliders,
  ArrowUp,
  ArrowDown,
  Eye,
  EyeOff,
  AlertCircle,
  LayoutGrid,
  List,
  Trash2,
  Upload,
} from 'lucide-react';

interface CompressedImageResult {
  file: File;
  dataUrl: string;
  originalBytes: number;
  compressedBytes: number;
  format: 'webp' | 'jpeg';
}

function formatKb(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), mime, quality));
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not encode compressed image'));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(blob);
  });
}

/**
 * Automatically resize & compress any uploaded dish photo (including large 5-15 MB phone photos)
 * into a tiny, fast-rendering WebP (fallback JPEG) under ~45 KB for instant menu & mobile loading.
 */
async function compressImageFile(
  file: File,
  baseName: string,
  maxW = 600,
  maxH = 450,
  targetBytes = 45 * 1024
): Promise<CompressedImageResult> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Invalid or unsupported image file'));
      el.src = objectUrl;
    });

    const scale = Math.min(1, maxW / img.width, maxH / img.height);
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Image compression unavailable in this browser');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // Fill light background in case a transparent PNG is converted to JPEG
    ctx.fillStyle = '#FAF6EE';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);

    // Prefer WebP (40-60% smaller than JPEG at identical sharpness); fall back to JPEG if unsupported
    let mime: 'image/webp' | 'image/jpeg' = 'image/webp';
    const probe = await canvasToBlob(canvas, 'image/webp', 0.78);
    let bestBlob: Blob | null = probe && probe.type === 'image/webp' ? probe : null;
    if (!bestBlob) {
      mime = 'image/jpeg';
      bestBlob = await canvasToBlob(canvas, 'image/jpeg', 0.78);
    }
    if (!bestBlob) throw new Error('Could not compress image');

    // Adaptively step down quality if still above targetBytes so menu loads fast on mobile
    for (const q of [0.66, 0.54, 0.44]) {
      if (bestBlob.size <= targetBytes) break;
      const next = await canvasToBlob(canvas, mime, q);
      if (next && next.size < bestBlob.size) {
        bestBlob = next;
      }
    }

    const format = mime === 'image/webp' ? 'webp' : 'jpeg';
    const ext = format === 'webp' ? 'webp' : 'jpg';
    const safe = (baseName || 'dish').replace(/[^a-z0-9_-]+/gi, '-').slice(0, 40) || 'dish';
    const compressedFile = new File([bestBlob], `${safe}.${ext}`, { type: mime });
    const dataUrl = await blobToDataUrl(bestBlob);
    return {
      file: compressedFile,
      dataUrl,
      originalBytes: file.size,
      compressedBytes: bestBlob.size,
      format,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

interface MenuViewProps {
  menuItems: MenuItem[];
  categories: Category[];
  modifierGroups: ModifierGroup[];
  onSaveMenuItem: (item: MenuItem) => void;
  onSaveCategory: (category: Category) => void;
  onSaveCategoriesBatch: (categories: Category[]) => void;
  onSaveModifierGroup: (group: ModifierGroup) => void;
  onApplyStockChanges: (changes: StockChange[]) => void;
  onShowToast: (msg: string, type: 'success' | 'warning' | 'error' | 'info') => void;
}

export function MenuView({
  menuItems,
  categories,
  modifierGroups,
  onSaveMenuItem,
  onSaveCategory,
  onSaveCategoriesBatch,
  onSaveModifierGroup,
  onApplyStockChanges,
  onShowToast,
}: MenuViewProps) {
  // Top-level tab: Menu Items vs Modifier Groups
  const [activeTab, setActiveTab] = useState<'items' | 'modifiers'>('items');
  const [itemsViewMode, setItemsViewMode] = useState<'table' | 'grid'>('table');

  // Selected category in sidebar (or 'all')
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Item Modal state
  const [editingItem, setEditingItem] = useState<MenuItem | null>(null);
  const [isItemModalOpen, setIsItemModalOpen] = useState(false);

  // Item Form fields
  const [formName, setFormName] = useState('');
  const [formCode, setFormCode] = useState('');
  const [formCategory, setFormCategory] = useState<string>('mains');
  const [formPriceDollars, setFormPriceDollars] = useState('0.00');
  const [formStation, setFormStation] = useState<Station>('grill');
  const [formTaxRate, setFormTaxRate] = useState<'standard' | 'exempt'>('standard');
  const [formDescription, setFormDescription] = useState('');
  const [formModifierGroupIds, setFormModifierGroupIds] = useState<string[]>([]);
  const [formAvailable, setFormAvailable] = useState(true);
  const [formImage, setFormImage] = useState<string | null>(null);
  const [formImageAlt, setFormImageAlt] = useState<string>('');
  const [uploadingImage, setUploadingImage] = useState(false);
  const [formTrackStock, setFormTrackStock] = useState(false);
  const [formStockOnHand, setFormStockOnHand] = useState('0');
  const [formParLevel, setFormParLevel] = useState('16');
  const [formLowStockAt, setFormLowStockAt] = useState('4');
  const [stockError, setStockError] = useState('');

  // Photo picker state
  const [isPhotoPickerOpen, setIsPhotoPickerOpen] = useState(false);
  const [pickerImage, setPickerImage] = useState<string | null>(null);
  const [pickerAlt, setPickerAlt] = useState<string>('');

  // Category Edit / Add Modal
  const [editingCategory, setEditingCategory] = useState<Category | null>(null);
  const [isCategoryModalOpen, setIsCategoryModalOpen] = useState(false);
  const [catNameInput, setCatNameInput] = useState('');

  // Modifier Group Modal State
  const [editingGroup, setEditingGroup] = useState<ModifierGroup | null>(null);
  const [isGroupModalOpen, setIsGroupModalOpen] = useState(false);
  const [groupName, setGroupName] = useState('');
  const [groupSelectionType, setGroupSelectionType] = useState<'single' | 'multiple'>('single');
  const [groupMinRequired, setGroupMinRequired] = useState(0);
  const [groupMaxAllowed, setGroupMaxAllowed] = useState(1);
  const [groupOptions, setGroupOptions] = useState<
    { id: string; name: string; priceDeltaCents: number }[]
  >([]);

  const categoryNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of categories) map.set(c.id, c.name);
    return map;
  }, [categories]);

  // Item count per category map
  const catItemCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of menuItems) {
      if (!item.archived) {
        counts.set(item.category, (counts.get(item.category) || 0) + 1);
      }
    }
    return counts;
  }, [menuItems]);

  // Filtered Menu Items
  const filteredItems = useMemo(() => {
    return menuItems.filter((item) => {
      if (item.archived) return false;
      const matchesCat =
        selectedCategory === 'all' || item.category === selectedCategory;
      const q = searchQuery.toLowerCase().trim();
      const matchesSearch =
        !q ||
        item.name.toLowerCase().includes(q) ||
        item.code.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q);
      return matchesCat && matchesSearch;
    });
  }, [menuItems, selectedCategory, searchQuery]);

  // Open Item Form
  const handleOpenItemForm = (item?: MenuItem) => {
    setStockError('');
    if (item) {
      setEditingItem(item);
      setFormName(item.name);
      setFormCode(item.code);
      setFormCategory(item.category);
      setFormPriceDollars((item.priceCents / 100).toFixed(2));
      setFormStation(item.station || DEFAULT_STATION_BY_CATEGORY[item.category] || 'grill');
      setFormTaxRate(item.taxCategory === 'exempt' ? 'exempt' : 'standard');
      setFormDescription(item.description);
      setFormModifierGroupIds([...item.modifierGroupIds]);
      setFormAvailable(item.available);
      setFormImage(normalizeDishImageUrl(item.image));
      setFormImageAlt(item.imageAlt);
      setFormTrackStock(item.trackStock);
      setFormStockOnHand(String(item.stockOnHand));
      setFormParLevel(String(item.parLevel));
      setFormLowStockAt(String(item.lowStockAt));
    } else {
      const cat = selectedCategory !== 'all' ? selectedCategory : 'mains';
      setEditingItem(null);
      setFormName('');
      setFormCode('');
      setFormCategory(cat);
      setFormPriceDollars('12.00');
      setFormStation(DEFAULT_STATION_BY_CATEGORY[cat] || 'grill');
      setFormTaxRate('standard');
      setFormDescription('');
      setFormModifierGroupIds([]);
      setFormAvailable(true);
      setFormImage(null);
      setFormImageAlt('');
      setFormTrackStock(false);
      setFormStockOnHand('0');
      setFormParLevel('16');
      setFormLowStockAt('4');
    }
    setIsItemModalOpen(true);
  };

  // Save Item
  const handleSaveItem = () => {
    if (!formName.trim()) {
      onShowToast('Item name is required', 'error');
      return;
    }
    const parsedCents = Math.round(parseFloat(formPriceDollars || '0') * 100);
    if (isNaN(parsedCents) || parsedCents < 0) {
      onShowToast('Invalid price entered', 'error');
      return;
    }

    const onHand = Math.max(0, Math.round(Number(formStockOnHand) || 0));
    const par = Math.max(0, Math.round(Number(formParLevel) || 0));
    const lowAt = Math.max(0, Math.round(Number(formLowStockAt) || 0));

    if (formTrackStock && lowAt > par) {
      setStockError("Low-stock level can't be above par.");
      return;
    }
    setStockError('');

    const prevOnHand = editingItem ? editingItem.stockOnHand : onHand;
    const itemId = editingItem ? editingItem.id : `item-${Date.now()}`;

    const itemToSave: MenuItem = {
      id: itemId,
      name: formName.trim(),
      code: formCode.trim() || `ITM-${Math.floor(Math.random() * 900 + 100)}`,
      category: formCategory,
      priceCents: parsedCents,
      description: formDescription.trim(),
      available: formTrackStock && onHand === 0 ? false : formAvailable,
      station: formStation,
      taxCategory: formTaxRate,
      ingredientsAllergens: editingItem?.ingredientsAllergens || '',
      modifierGroupIds: formModifierGroupIds,
      archived: false,
      image: formImage,
      imageAlt: formImage ? formImageAlt : '',
      trackStock: formTrackStock,
      stockOnHand: formTrackStock ? (editingItem ? prevOnHand : onHand) : 0,
      parLevel: formTrackStock ? par : 0,
      lowStockAt: formTrackStock ? lowAt : 0,
      autoEightySixed: formTrackStock && onHand === 0 ? true : editingItem?.autoEightySixed || false,
    };

    onSaveMenuItem(itemToSave);
    if (editingItem && formTrackStock && onHand !== prevOnHand) {
      onApplyStockChanges([
        {
          menuItemId: itemId,
          setTo: onHand,
          reason: 'count',
          note: 'Edited in Menu',
        },
      ]);
    }
    setIsItemModalOpen(false);
    onShowToast(`Saved ${itemToSave.name}`, 'success');
  };

  // Toggle 86 / Available
  const handleToggleAvailable = (item: MenuItem) => {
    const nextAvail = !item.available;
    const updated: MenuItem = { ...item, available: nextAvail };
    onSaveMenuItem(updated);
    onShowToast(
      nextAvail ? `${item.name} is now Available` : `${item.name} is 86'd (Unavailable)`,
      nextAvail ? 'success' : 'warning'
    );
  };

  // Archive Item
  const handleArchiveItem = (item: MenuItem) => {
    const updated: MenuItem = { ...item, archived: true };
    onSaveMenuItem(updated);
    onShowToast(`Archived ${item.name}`, 'info');
  };

  const handleAddCategory = () => {
    const raw = prompt('New category name:');
    const name = raw?.trim();
    if (!name) return;
    if (categories.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      onShowToast('A category with this name already exists', 'warning');
      return;
    }
    const maxSort = categories.reduce((m, c) => Math.max(m, c.sortOrder), 0);
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `cat-${Date.now()}`;
    onSaveCategory({
      id: categories.some((c) => c.id === id) ? `${id}-${Date.now()}` : id,
      name,
      sortOrder: maxSort + 1,
      visible: true,
    });
    onShowToast(`Category "${name}" added`, 'success');
  };

  const handleDeleteCategory = (cat: Category, itemCount: number) => {
    if (itemCount > 0) {
      onShowToast(`Move or archive the ${itemCount} item(s) in "${cat.name}" before deleting it.`, 'warning');
      return;
    }
    if (!confirm(`Delete category "${cat.name}"?`)) return;
    const remaining = categories
      .filter((c) => c.id !== cat.id)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((c, idx) => ({ ...c, sortOrder: idx + 1 }));
    onSaveCategoriesBatch(remaining);
    if (selectedCategory === cat.id) setSelectedCategory('all');
    onShowToast(`Category "${cat.name}" deleted`, 'info');
  };

  // Move Category Up / Down
  const handleMoveCategory = (index: number, direction: 'up' | 'down') => {
    const sorted = [...categories].sort((a, b) => a.sortOrder - b.sortOrder);
    const targetIdx = direction === 'up' ? index - 1 : index + 1;
    if (targetIdx < 0 || targetIdx >= sorted.length) return;

    const temp = sorted[index];
    sorted[index] = sorted[targetIdx];
    sorted[targetIdx] = temp;

    const updated = sorted.map((cat, idx) => ({ ...cat, sortOrder: idx + 1 }));
    onSaveCategoriesBatch(updated);
  };

  // Toggle Category Visibility
  const handleToggleCategoryVisible = (cat: Category) => {
    const updated = { ...cat, visible: !cat.visible };
    onSaveCategory(updated);
    onShowToast(
      `${cat.name} visibility ${updated.visible ? 'enabled' : 'hidden'} on Register`,
      'info'
    );
  };

  // Save Modifier Group
  const handleOpenGroupModal = (group?: ModifierGroup) => {
    if (group) {
      setEditingGroup(group);
      setGroupName(group.name);
      setGroupSelectionType(group.selectionType);
      setGroupMinRequired(group.minRequired);
      setGroupMaxAllowed(group.maxAllowed);
      setGroupOptions(group.options.map((o) => ({ ...o })));
    } else {
      setEditingGroup(null);
      setGroupName('');
      setGroupSelectionType('single');
      setGroupMinRequired(0);
      setGroupMaxAllowed(1);
      setGroupOptions([
        { id: `opt-${Date.now()}-1`, name: 'Regular', priceDeltaCents: 0 },
      ]);
    }
    setIsGroupModalOpen(true);
  };

  const handleSaveModifierGroup = () => {
    if (!groupName.trim()) {
      onShowToast('Modifier group name is required', 'error');
      return;
    }
    if (groupOptions.length === 0) {
      onShowToast('Add at least one option to the group', 'error');
      return;
    }

    const group: ModifierGroup = {
      id: editingGroup ? editingGroup.id : `mg-${Date.now()}`,
      name: groupName.trim(),
      selectionType: groupSelectionType,
      minRequired: groupMinRequired,
      maxAllowed: groupSelectionType === 'single' ? 1 : groupMaxAllowed,
      options: groupOptions,
    };

    onSaveModifierGroup(group);
    setIsGroupModalOpen(false);
    onShowToast(`Saved modifier group ${group.name}`, 'success');
  };

  return (
    <div className="flex-1 flex flex-col p-4 lg:p-6 max-w-[1440px] w-full mx-auto overflow-y-auto">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 pb-4 border-b border-[#E3D5BE]">
        <div>
          <h1 className="text-[24px] font-semibold text-[#2B1B12] leading-tight">
            Menu & Modifiers
          </h1>
          <p className="text-[13px] text-[#6B584C] mt-0.5">
            Configure dishes, prices, 86 availability, and modifier option groups
          </p>
        </div>

        {/* Top Tab Toggle: Items vs Modifiers */}
        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-md border border-[#E3D5BE] bg-white p-0.5">
            <button
              onClick={() => setActiveTab('items')}
              className={`px-3 py-1.5 text-[13px] font-semibold rounded flex items-center gap-1.5 transition-colors ${
                activeTab === 'items'
                  ? 'bg-[#2B1B12] text-white'
                  : 'text-[#6B584C] hover:text-[#2B1B12]'
              }`}
            >
              <Layers className="w-4 h-4" />
              Menu Items
            </button>
            <button
              onClick={() => setActiveTab('modifiers')}
              className={`px-3 py-1.5 text-[13px] font-semibold rounded flex items-center gap-1.5 transition-colors ${
                activeTab === 'modifiers'
                  ? 'bg-[#2B1B12] text-white'
                  : 'text-[#6B584C] hover:text-[#2B1B12]'
              }`}
            >
              <Sliders className="w-4 h-4" />
              Modifier Groups
            </button>
          </div>

          {activeTab === 'items' && (
            <button
              onClick={() => handleOpenItemForm()}
              className="h-[38px] px-4 rounded-md bg-[#6E1414] text-white text-[13px] font-semibold hover:bg-[#550E0E] transition-colors flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" />
              New Item
            </button>
          )}

          {activeTab === 'modifiers' && (
            <button
              onClick={() => handleOpenGroupModal()}
              className="h-[38px] px-4 rounded-md bg-[#6E1414] text-white text-[13px] font-semibold hover:bg-[#550E0E] transition-colors flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" />
              New Group
            </button>
          )}
        </div>
      </div>

      {activeTab === 'items' ? (
        /* TWO-COLUMN MANAGEMENT INTERFACE: Categories on left (240px), Item Table on right */
        <div className="flex flex-col md:flex-row gap-6 my-4 flex-1">
          {/* Category List Sidebar (Left) */}
          <div className="w-full md:w-[240px] flex flex-col gap-2 shrink-0">
            <div className="flex items-center justify-between pb-1 border-b border-[#E3D5BE]">
              <span className="text-[12px] font-bold uppercase tracking-wider text-[#6B584C]">
                Categories
              </span>
              <button
                type="button"
                onClick={handleAddCategory}
                className="text-[12px] font-semibold text-[#6E1414] hover:underline inline-flex items-center gap-0.5"
              >
                <Plus className="w-3.5 h-3.5" /> Add
              </button>
            </div>

            <div className="flex flex-col gap-1">
              <button
                onClick={() => setSelectedCategory('all')}
                className={`p-2.5 rounded-lg text-left text-[14px] font-semibold flex items-center justify-between transition-colors ${
                  selectedCategory === 'all'
                    ? 'bg-[#FDF4E7] text-[#6E1414] border border-[#6E1414]'
                    : 'bg-white text-[#2B1B12] border border-[#E3D5BE] hover:bg-[#FAF6EE]'
                }`}
              >
                <span>All Items</span>
                <span className="text-[12px] tabular-nums font-normal text-[#6B584C]">
                  {menuItems.filter((i) => !i.archived).length}
                </span>
              </button>

              {categories
                .sort((a, b) => a.sortOrder - b.sortOrder)
                .map((cat, idx) => {
                  const isSelected = selectedCategory === cat.id;
                  const count = catItemCounts.get(cat.id) || 0;

                  return (
                    <div
                      key={cat.id}
                      className={`p-2 rounded-lg text-left text-[13px] flex items-center justify-between border transition-colors ${
                        isSelected
                          ? 'bg-[#FDF4E7] text-[#6E1414] border-[#6E1414] font-semibold'
                          : 'bg-white text-[#2B1B12] border-[#E3D5BE] hover:bg-[#FAF6EE]'
                      }`}
                    >
                      <button
                        onClick={() => setSelectedCategory(cat.id)}
                        className="flex-1 text-left flex items-center justify-between pr-2"
                      >
                        <span className="truncate">{cat.name}</span>
                        <span className="text-[11px] text-[#6B584C] tabular-nums">
                          {count}
                        </span>
                      </button>

                      {/* Reorder and visibility controls */}
                      <div className="flex items-center gap-0.5">
                        <button
                          onClick={() => handleMoveCategory(idx, 'up')}
                          disabled={idx === 0}
                          className="p-1 text-[#6B584C] disabled:opacity-20 hover:text-black"
                          title="Move category up"
                        >
                          <ArrowUp className="w-3 h-3" />
                        </button>
                        <button
                          onClick={() => handleMoveCategory(idx, 'down')}
                          disabled={idx === categories.length - 1}
                          className="p-1 text-[#6B584C] disabled:opacity-20 hover:text-black"
                          title="Move category down"
                        >
                          <ArrowDown className="w-3 h-3" />
                        </button>
                        <button
                          onClick={() => handleToggleCategoryVisible(cat)}
                          className={`p-1 ${
                            cat.visible ? 'text-[#256044]' : 'text-[#AD3030]'
                          }`}
                          title={
                            cat.visible
                              ? 'Visible on Register'
                              : 'Hidden from Register'
                          }
                        >
                          {cat.visible ? (
                            <Eye className="w-3.5 h-3.5" />
                          ) : (
                            <EyeOff className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteCategory(cat, count)}
                          className="p-1 text-[#6B584C] hover:text-[#AD3030]"
                          title="Delete category"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
            </div>
          </div>

          {/* Item Table / Grid (Right) */}
          <div className="flex-1 flex flex-col gap-3 min-w-0">
            {/* Search filter bar + View toggle */}
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-[#6B584C] absolute left-3 top-3.5" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search by item name, code or description..."
                  className="h-[44px] pl-9 pr-3 w-full rounded-lg border border-[#E3D5BE] bg-white text-[13px] focus:outline-none focus:ring-2 focus:ring-[#6E1414]"
                />
              </div>
              <div className="inline-flex rounded-lg border border-[#E3D5BE] bg-white p-0.5 shrink-0">
                <button
                  type="button"
                  aria-label="Table view"
                  aria-pressed={itemsViewMode === 'table'}
                  onClick={() => setItemsViewMode('table')}
                  className={`w-11 h-10 rounded-md flex items-center justify-center ${
                    itemsViewMode === 'table' ? 'bg-[#2B1B12] text-white' : 'text-[#2B1B12]'
                  }`}
                >
                  <List className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  aria-label="Grid view"
                  aria-pressed={itemsViewMode === 'grid'}
                  onClick={() => setItemsViewMode('grid')}
                  className={`w-11 h-10 rounded-md flex items-center justify-center ${
                    itemsViewMode === 'grid' ? 'bg-[#2B1B12] text-white' : 'text-[#2B1B12]'
                  }`}
                >
                  <LayoutGrid className="w-4 h-4" />
                </button>
              </div>
            </div>

            {itemsViewMode === 'grid' ? (
              <div
                className="grid gap-3"
                style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))' }}
              >
                {filteredItems.map((item) => (
                  <div
                    key={item.id}
                    className="bg-white border border-[#E3D5BE] rounded-[10px] overflow-hidden flex flex-col"
                  >
                    <div className="relative">
                      <StationChip station={item.station} />
                      <DishImage
                        item={item}
                        variant="tile"
                        sizes="200px"
                        className={`w-full aspect-[3/2] ${!item.available ? 'opacity-45 grayscale-[60%]' : ''}`}
                      />
                    </div>
                    <div className="p-3 flex-1 flex flex-col justify-between gap-2">
                      <div>
                        <div className="font-serif font-semibold text-[15px] leading-[19px] text-[#2B1B12] line-clamp-2">
                          {item.name}
                        </div>
                        <div className="mt-1 font-bold text-[15px] tabular-nums text-[#2B1B12]">
                          {formatCents(item.priceCents)}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 pt-2 border-t border-[#E3D5BE]">
                        <button
                          type="button"
                          onClick={() => handleToggleAvailable(item)}
                          className={`flex-1 h-11 px-2 rounded text-[12px] font-semibold border ${
                            item.available
                              ? 'bg-[#EAF5EE] text-[#256044] border-[#256044]/30'
                              : 'bg-[#FDECEC] text-[#AD3030] border-[#AD3030]/30'
                          }`}
                        >
                          {item.available ? 'Available' : "86'd"}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenItemForm(item)}
                          className="h-11 px-3 rounded border border-[#E3D5BE] bg-white text-[12px] font-semibold text-[#2B1B12] hover:bg-[#FAF6EE]"
                        >
                          Edit
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
            /* Table */
            <div className="bg-white rounded-lg border border-[#E3D5BE] overflow-hidden flex flex-col">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[13px] border-collapse">
                  <thead>
                    <tr className="border-b border-[#E3D5BE] bg-[#FAF6EE] text-[11px] font-semibold text-[#6B584C] uppercase tracking-wider">
                      <th className="p-3">Name & Code</th>
                      <th className="p-3">Category</th>
                      <th className="p-3">Base Price</th>
                      <th className="p-3">Station</th>
                      <th className="p-3">Tax</th>
                      <th className="p-3 text-center">Modifiers</th>
                      <th className="p-3">Availability (86)</th>
                      <th className="p-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E3D5BE]">
                    {filteredItems.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="p-8 text-center text-[#6B584C]">
                          No menu items match the current filter.
                        </td>
                      </tr>
                    ) : (
                      filteredItems.map((item) => (
                        <tr
                          key={item.id}
                          className={`hover:bg-[#FAF6EE]/70 transition-colors ${
                            !item.available ? 'bg-[#FAF6EE]/40' : ''
                          }`}
                        >
                          <td className="p-3">
                            <div className="flex items-center gap-3">
                              <DishImage
                                item={item}
                                variant="thumb"
                                sizes="60px"
                                rounded="rounded-[4px]"
                                className="w-[60px] h-[40px] shrink-0"
                              />
                              <div>
                                <span className="font-semibold text-[#2B1B12] block leading-tight font-serif text-[15px]">
                                  {item.name}
                                </span>
                                <span className="text-[11px] text-[#6B584C]">
                                  {item.code}
                                </span>
                              </div>
                            </div>
                          </td>

                          <td className="p-3 text-[#6B584C]">
                            {categoryNameById.get(item.category) || item.category}
                          </td>

                          <td className="p-3 font-bold tabular-nums text-[#2B1B12]">
                            {formatCents(item.priceCents)}
                          </td>

                          <td className="p-3 text-[#6B584C]">
                            {stationLabel(item.station)}
                          </td>

                          <td className="p-3">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${
                                item.taxCategory === 'standard'
                                  ? 'bg-[#EAF5EE] text-[#256044]'
                                  : 'bg-[#FAF6EE] text-[#6B584C] border border-[#E3D5BE]'
                              }`}
                            >
                              {item.taxCategory === 'standard' ? 'Standard 8.25%' : 'Tax exempt'}
                            </span>
                          </td>

                          <td className="p-3 text-center tabular-nums font-semibold">
                            {item.modifierGroupIds.length > 0 ? (
                              <span className="px-2 py-0.5 rounded-full bg-[#FDF4E7] text-[#6E1414] text-[11px]">
                                {item.modifierGroupIds.length} groups
                              </span>
                            ) : (
                              <span className="text-[#6B584C] text-[11px]">None</span>
                            )}
                          </td>

                          {/* Direct Row Action: 86 / Available Toggle */}
                          <td className="p-3">
                            <button
                              onClick={() => handleToggleAvailable(item)}
                              className={`h-[30px] px-2.5 rounded text-[12px] font-semibold border transition-colors flex items-center gap-1.5 ${
                                item.available
                                  ? 'bg-[#EAF5EE] text-[#256044] border-[#256044]/30 hover:bg-[#d8edd0]'
                                  : 'bg-[#FDECEC] text-[#AD3030] border-[#AD3030]/30 hover:bg-[#fad4d4]'
                              }`}
                            >
                              {item.available ? (
                                <>
                                  <Check className="w-3 h-3" />
                                  Available
                                </>
                              ) : (
                                <>
                                  <X className="w-3 h-3" />
                                  86'd
                                </>
                              )}
                            </button>
                          </td>

                          {/* Edit / Archive actions */}
                          <td className="p-3 text-right">
                            <div className="flex items-center justify-end gap-1">
                              <button
                                onClick={() => handleOpenItemForm(item)}
                                className="p-1.5 rounded text-[#6B584C] hover:text-[#2B1B12] hover:bg-[#FAF6EE]"
                                title="Edit item details"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => handleArchiveItem(item)}
                                className="p-1.5 rounded text-[#AD3030] hover:bg-[#FDECEC]"
                                title="Archive item"
                              >
                                <Archive className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
            )}
          </div>
        </div>
      ) : (
        /* MODIFIER GROUPS TAB */
        <div className="my-4 flex flex-col gap-4">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {modifierGroups.map((group) => (
              <div
                key={group.id}
                className="p-4 rounded-lg border border-[#E3D5BE] bg-white flex flex-col justify-between gap-3"
              >
                <div>
                  <div className="flex items-start justify-between pb-2 border-b border-[#E3D5BE]">
                    <div>
                      <h3 className="font-bold text-[16px] text-[#2B1B12]">
                        {group.name}
                      </h3>
                      <span className="text-[12px] text-[#6B584C]">
                        {group.selectionType === 'single'
                          ? 'Single selection'
                          : `Multi-select (min ${group.minRequired}, max ${group.maxAllowed})`}
                      </span>
                    </div>
                    <button
                      onClick={() => handleOpenGroupModal(group)}
                      className="p-1.5 rounded text-[#6B584C] hover:text-[#2B1B12] hover:bg-[#FAF6EE]"
                    >
                      <Pencil className="w-4 h-4" />
                    </button>
                  </div>

                  {/* Options List */}
                  <div className="flex flex-col gap-1 pt-3">
                    {group.options.map((opt) => (
                      <div
                        key={opt.id}
                        className="flex justify-between items-center text-[13px] py-1 border-b border-[#E3D5BE]/40"
                      >
                        <span className="text-[#2B1B12]">{opt.name}</span>
                        <span className="font-semibold tabular-nums text-[#6B584C]">
                          {opt.priceDeltaCents > 0
                            ? `+${formatCents(opt.priceDeltaCents)}`
                            : 'No charge'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="pt-2 text-[12px] text-[#6B584C]">
                  {group.minRequired > 0 ? (
                    <span className="text-[#6E1414] font-semibold">
                      Required choice for guest
                    </span>
                  ) : (
                    <span>Optional addon</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Item Create / Edit Modal */}
      {isItemModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 overflow-y-auto">
          <div 
            className="bg-white rounded-lg border border-[#E3D5BE] w-full max-w-lg p-6 flex flex-col gap-4 max-h-[90vh] overflow-y-auto"
            style={{ boxShadow: '0 8px 24px rgba(35,30,20,0.14)' }}
          >
            <div className="flex items-center justify-between pb-3 border-b border-[#E3D5BE]">
              <h3 className="font-semibold text-[17px] text-[#2B1B12]">
                {editingItem ? `Edit ${editingItem.name}` : 'New Menu Item'}
              </h3>
              <button
                onClick={() => setIsItemModalOpen(false)}
                className="text-[#6B584C] hover:text-[#2B1B12]"
              >
                ✕
              </button>
            </div>

            <div className="flex flex-col gap-3 text-[13px]">
              {/* Photo field */}
              <div className="p-3 rounded-lg bg-[#FAF6EE] border border-[#E3D5BE] flex flex-col sm:flex-row items-start sm:items-center gap-4">
                <DishImage
                  item={{
                    name: formName || 'New Dish',
                    image: formImage,
                    imageAlt: formImageAlt,
                    category: formCategory,
                    code: formCode,
                  }}
                  variant="tile"
                  sizes="240px"
                  rounded="rounded-[8px]"
                  className="w-[240px] h-[160px] shrink-0"
                />
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <label className={`h-10 px-3.5 rounded-lg bg-[#6E1414] hover:bg-[#550E0E] text-white text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${uploadingImage ? 'opacity-60 pointer-events-none' : ''}`}>
                      <Upload className="w-4 h-4" />
                      <span>{uploadingImage ? 'Uploading…' : 'Upload from device'}</span>
                      <input
                        type="file"
                        accept="image/*"
                        disabled={uploadingImage}
                        className="hidden"
                        onChange={async (e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) return;
                          setUploadingImage(true);
                          try {
                            // Automatically resize & compress to fast WebP (<= ~45 KB) before upload
                            const baseName = formName || file.name.replace(/\.[^.]+$/, '');
                            const compressed = await compressImageFile(file, baseName);
                            let finalUrl = compressed.dataUrl;
                            if (getSession()?.outlet) {
                              try {
                                finalUrl = await uploadImage(compressed.file);
                              } catch {
                                // Fall back to the compact compressed data URL so saving still succeeds
                                finalUrl = compressed.dataUrl;
                              }
                            }
                            setFormImage(finalUrl);
                            setFormImageAlt(baseName);
                            onShowToast(
                              `Compressed ${formatKb(compressed.originalBytes)} → ${formatKb(compressed.compressedBytes)} (${compressed.format.toUpperCase()}) — click Save Item to publish`,
                              'success'
                            );
                          } catch (err: any) {
                            onShowToast(err?.message || 'Could not load image file', 'error');
                          } finally {
                            setUploadingImage(false);
                          }
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setPickerImage(formImage);
                        setPickerAlt(formImageAlt);
                        setIsPhotoPickerOpen(true);
                      }}
                      className="h-10 px-3.5 rounded-lg border border-[#E3D5BE] bg-white text-[13px] font-semibold text-[#2B1B12] hover:bg-[#FAF6EE]"
                    >
                      Built-in library
                    </button>
                    {formImage && (
                      <button
                        type="button"
                        onClick={() => {
                          setFormImage(null);
                          setFormImageAlt('');
                        }}
                        className="h-10 px-3 rounded-lg text-[12px] font-medium text-[#AD3030] hover:bg-[#FDECEC]"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                  <p className="text-[12px] text-[#6B584C]">
                    Upload an image from your device or choose from the built-in library.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-medium text-[#2B1B12] block mb-1">
                    Item Name *
                  </label>
                  <input
                    type="text"
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    placeholder="e.g. Sourdough Loaf"
                    className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[13px]"
                  />
                </div>
                <div>
                  <label className="font-medium text-[#2B1B12] block mb-1">
                    Short Code
                  </label>
                  <input
                    type="text"
                    value={formCode}
                    onChange={(e) => setFormCode(e.target.value)}
                    placeholder="e.g. STR-01"
                    className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[13px]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-medium text-[#2B1B12] block mb-1">
                    Category *
                  </label>
                  <select
                    value={formCategory}
                    onChange={(e) => setFormCategory(e.target.value)}
                    className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[13px] bg-white capitalize"
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="font-medium text-[#2B1B12] block mb-1">
                    Base Price ($) *
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={formPriceDollars}
                    onChange={(e) => setFormPriceDollars(e.target.value)}
                    className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[14px] font-bold tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-medium text-[#2B1B12] block mb-1">
                    Preparation Station
                  </label>
                  <select
                    value={formStation}
                    onChange={(e) => setFormStation(e.target.value as Station)}
                    className="h-[44px] px-3 w-full rounded border border-[#E3D5BE] text-[13px] bg-white"
                  >
                    {STATIONS.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="font-medium text-[#2B1B12] block mb-1">
                    Tax Treatment
                  </label>
                  <select
                    value={formTaxRate}
                    onChange={(e) => setFormTaxRate(e.target.value as 'standard' | 'exempt')}
                    className="h-[44px] px-3 w-full rounded border border-[#E3D5BE] text-[13px] bg-white"
                  >
                    <option value="standard">Standard 8.25%</option>
                    <option value="exempt">Tax exempt</option>
                  </select>
                </div>
              </div>

              {/* Stock fieldset */}
              <fieldset className="p-3 rounded-lg border border-[#E3D5BE] space-y-3">
                <div className="flex items-center justify-between">
                  <legend className="text-[13px] font-semibold text-[#2B1B12]">Stock</legend>
                  <label className="flex items-center gap-2 text-[13px] font-medium cursor-pointer">
                    <span>Track portions</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={formTrackStock}
                      onClick={() => setFormTrackStock((v) => !v)}
                      className={`w-12 h-7 rounded-full transition-colors p-0.5 ${
                        formTrackStock ? 'bg-[#6E1414]' : 'bg-[#E3D5BE]'
                      }`}
                    >
                      <span
                        className={`block w-6 h-6 rounded-full bg-white transition-transform ${
                          formTrackStock ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </label>
                </div>
                {formTrackStock && (
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label className="block text-[12px] text-[#6B584C] mb-1">On hand</label>
                      <input
                        type="number"
                        min={0}
                        value={formStockOnHand}
                        onChange={(e) => setFormStockOnHand(e.target.value)}
                        className="h-11 px-2.5 w-full rounded border border-[#E3D5BE] tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block text-[12px] text-[#6B584C] mb-1">Par level</label>
                      <input
                        type="number"
                        min={0}
                        value={formParLevel}
                        onChange={(e) => {
                          setFormParLevel(e.target.value);
                          setStockError('');
                        }}
                        className="h-11 px-2.5 w-full rounded border border-[#E3D5BE] tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block text-[12px] text-[#6B584C] mb-1">Low at</label>
                      <input
                        type="number"
                        min={0}
                        value={formLowStockAt}
                        onChange={(e) => {
                          setFormLowStockAt(e.target.value);
                          setStockError('');
                        }}
                        className="h-11 px-2.5 w-full rounded border border-[#E3D5BE] tabular-nums"
                      />
                    </div>
                  </div>
                )}
                {stockError && <p className="text-[12px] text-[#AD3030]">{stockError}</p>}
              </fieldset>

              <div>
                <label className="font-medium text-[#2B1B12] block mb-1">
                  Item Description
                </label>
                <textarea
                  rows={2}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="Ingredients, allergen warnings, or serving size..."
                  className="p-2 w-full rounded border border-[#E3D5BE] text-[13px]"
                />
              </div>

              {/* Modifier Groups Assignment */}
              <div className="flex flex-col gap-1.5">
                <label className="font-medium text-[#2B1B12] block">
                  Assigned Modifier Groups
                </label>
                <div className="grid grid-cols-2 gap-2 p-2 rounded border border-[#E3D5BE] bg-[#FAF6EE] max-h-40 overflow-y-auto">
                  {modifierGroups.map((group) => {
                    const isChecked = formModifierGroupIds.includes(group.id);
                    return (
                      <label
                        key={group.id}
                        className="flex items-center gap-2 text-[13px] cursor-pointer bg-white p-2 rounded border border-[#E3D5BE]"
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => {
                            if (isChecked) {
                              setFormModifierGroupIds(
                                formModifierGroupIds.filter((id) => id !== group.id)
                              );
                            } else {
                              setFormModifierGroupIds([
                                ...formModifierGroupIds,
                                group.id,
                              ]);
                            }
                          }}
                          className="text-[#6E1414] focus:ring-[#6E1414]"
                        />
                        <span>{group.name}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* Immediate Availability */}
              <label className="flex items-center gap-2 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={formAvailable}
                  onChange={(e) => setFormAvailable(e.target.checked)}
                  className="text-[#6E1414] focus:ring-[#6E1414]"
                />
                <span className="font-medium text-[#2B1B12]">
                  Item is currently available in stock
                </span>
              </label>
            </div>

            <div className="pt-3 border-t border-[#E3D5BE] flex justify-end gap-2">
              <button
                onClick={() => setIsItemModalOpen(false)}
                className="h-[40px] px-4 rounded border border-[#E3D5BE] text-[14px]"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveItem}
                className="h-[40px] px-5 rounded bg-[#6E1414] text-white text-[14px] font-semibold hover:bg-[#550E0E]"
              >
                Save item
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modifier Group Create / Edit Modal */}
      {isGroupModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 overflow-y-auto">
          <div 
            className="bg-white rounded-lg border border-[#E3D5BE] w-full max-w-md p-6 flex flex-col gap-4 max-h-[90vh] overflow-y-auto"
            style={{ boxShadow: '0 8px 24px rgba(35,30,20,0.14)' }}
          >
            <div className="flex items-center justify-between pb-3 border-b border-[#E3D5BE]">
              <h3 className="font-semibold text-[17px] text-[#2B1B12]">
                {editingGroup ? `Edit ${editingGroup.name}` : 'New Modifier Group'}
              </h3>
              <button
                onClick={() => setIsGroupModalOpen(false)}
                className="text-[#6B584C] hover:text-[#2B1B12]"
              >
                ✕
              </button>
            </div>

            <div className="flex flex-col gap-3 text-[13px]">
              <div>
                <label className="font-medium text-[#2B1B12] block mb-1">
                  Group Name *
                </label>
                <input
                  type="text"
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  placeholder="e.g. Milk Options, Side Choice"
                  className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[13px]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-medium text-[#2B1B12] block mb-1">
                    Selection Type
                  </label>
                  <select
                    value={groupSelectionType}
                    onChange={(e) => setGroupSelectionType(e.target.value as any)}
                    className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[13px] bg-white"
                  >
                    <option value="single">Single Choice</option>
                    <option value="multiple">Multiple Choice</option>
                  </select>
                </div>
                <div>
                  <label className="font-medium text-[#2B1B12] block mb-1">
                    Min Required (0 = optional)
                  </label>
                  <input
                    type="number"
                    min="0"
                    max="5"
                    value={groupMinRequired}
                    onChange={(e) => setGroupMinRequired(parseInt(e.target.value) || 0)}
                    className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[13px]"
                  />
                </div>
              </div>

              {groupSelectionType === 'multiple' && (
                <div>
                  <label className="font-medium text-[#2B1B12] block mb-1">
                    Max Allowed Selections
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="10"
                    value={groupMaxAllowed}
                    onChange={(e) => setGroupMaxAllowed(parseInt(e.target.value) || 1)}
                    className="h-[40px] px-3 w-full rounded border border-[#E3D5BE] text-[13px]"
                  />
                </div>
              )}

              {/* Options list editor */}
              <div className="flex flex-col gap-2 pt-2 border-t border-[#E3D5BE]">
                <div className="flex justify-between items-center">
                  <span className="font-semibold text-[#2B1B12]">Options</span>
                  <button
                    type="button"
                    onClick={() =>
                      setGroupOptions([
                        ...groupOptions,
                        {
                          id: `opt-${Date.now()}-${groupOptions.length + 1}`,
                          name: '',
                          priceDeltaCents: 0,
                        },
                      ])
                    }
                    className="text-[#6E1414] text-[12px] font-bold hover:underline"
                  >
                    + Add option
                  </button>
                </div>

                {groupOptions.map((opt, i) => (
                  <div key={opt.id} className="flex items-center gap-2">
                    <input
                      type="text"
                      placeholder="Option name"
                      value={opt.name}
                      onChange={(e) => {
                        const updated = [...groupOptions];
                        updated[i].name = e.target.value;
                        setGroupOptions(updated);
                      }}
                      className="h-[36px] px-2.5 flex-1 rounded border border-[#E3D5BE] text-[13px]"
                    />
                    <div className="relative w-24">
                      <span className="absolute left-2 top-2 text-[#6B584C] text-[12px]">
                        +$
                      </span>
                      <input
                        type="number"
                        step="0.01"
                        placeholder="0.00"
                        value={(opt.priceDeltaCents / 100).toFixed(2)}
                        onChange={(e) => {
                          const val = Math.round(parseFloat(e.target.value || '0') * 100);
                          const updated = [...groupOptions];
                          updated[i].priceDeltaCents = isNaN(val) ? 0 : val;
                          setGroupOptions(updated);
                        }}
                        className="h-[36px] pl-6 pr-2 w-full rounded border border-[#E3D5BE] text-[13px] tabular-nums"
                      />
                    </div>
                    {groupOptions.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          setGroupOptions(groupOptions.filter((_, idx) => idx !== i))
                        }
                        className="p-1 text-[#AD3030]"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="pt-3 border-t border-[#E3D5BE] flex justify-end gap-2">
              <button
                onClick={() => setIsGroupModalOpen(false)}
                className="h-[40px] px-4 rounded border border-[#E3D5BE] text-[14px]"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveModifierGroup}
                className="h-[40px] px-5 rounded bg-[#6E1414] text-white text-[14px] font-semibold hover:bg-[#550E0E]"
              >
                Save group
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Photo Picker Modal */}
      <Modal
        open={isPhotoPickerOpen}
        onClose={() => setIsPhotoPickerOpen(false)}
        titleId="photo-picker-title"
        maxWidthClass="max-w-[720px]"
      >
        <div className="p-4 border-b border-[#E3D5BE] flex items-center justify-between">
          <h2 id="photo-picker-title" className="font-serif font-semibold text-[20px] text-[#2B1B12]">
            Choose a photo from the library
          </h2>
          <button
            type="button"
            onClick={() => setIsPhotoPickerOpen(false)}
            aria-label="Close photo picker"
            className="w-11 h-11 -mr-2 rounded-lg flex items-center justify-center text-[#6B584C] hover:bg-[#FAF6EE]"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto">
          <div
            className="grid gap-3"
            style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))' }}
          >
            <button
              type="button"
              aria-pressed={pickerImage === null}
              onClick={() => {
                setPickerImage(null);
                setPickerAlt('');
              }}
              className={`rounded-lg border p-1.5 text-left flex flex-col gap-1.5 ${
                pickerImage === null
                  ? 'border-[#6E1414] ring-[3px] ring-[#6E1414]'
                  : 'border-[#E3D5BE] hover:border-[#6E1414]'
              }`}
            >
              <DishImage
                item={{
                  name: formName || 'New Dish',
                  image: null,
                  imageAlt: '',
                  category: formCategory,
                  code: formCode,
                }}
                variant="tile"
                sizes="140px"
                rounded="rounded-[6px]"
                className="w-full aspect-[3/2]"
              />
              <span className="text-[12px] font-semibold text-[#2B1B12] leading-tight">
                No photo (typeset tile)
              </span>
            </button>

            {PHOTO_LIBRARY.map((entry) => {
              const src = `${DISH_IMAGES_BASE_URL}/${entry.file}`;
              const selected = normalizeDishImageUrl(pickerImage) === src;
              const usedBy = menuItems.find(
                (m) => normalizeDishImageUrl(m.image) === src && m.id !== editingItem?.id
              );
              const sourceItem = menuItems.find((m) => m.id === entry.sourceItemId);
              return (
                <button
                  key={entry.file}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    setPickerImage(src);
                    setPickerAlt(entry.alt);
                  }}
                  className={`rounded-lg border p-1.5 text-left flex flex-col gap-1.5 ${
                    selected
                      ? 'border-[#6E1414] ring-[3px] ring-[#6E1414]'
                      : 'border-[#E3D5BE] hover:border-[#6E1414]'
                  }`}
                >
                  <DishImage
                    item={{
                      name: sourceItem?.name || entry.file,
                      image: src,
                      imageAlt: entry.alt,
                      category: sourceItem?.category || 'mains',
                      code: '',
                    }}
                    variant="tile"
                    sizes="140px"
                    rounded="rounded-[6px]"
                    className="w-full aspect-[3/2]"
                  />
                  <span className="text-[12px] font-medium text-[#2B1B12] leading-tight line-clamp-2">
                    {sourceItem?.name || entry.file}
                  </span>
                  {usedBy && (
                    <span className="text-[11px] text-[#6B584C] leading-tight truncate">
                      Also on: {usedBy.name}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="p-4 border-t border-[#E3D5BE] flex justify-end gap-2">
          <button
            type="button"
            onClick={() => setIsPhotoPickerOpen(false)}
            className="h-11 px-4 rounded-lg border border-[#E3D5BE] bg-white text-[14px] font-semibold"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => {
              setFormImage(pickerImage);
              setFormImageAlt(pickerAlt);
              setIsPhotoPickerOpen(false);
            }}
            className="h-11 px-5 rounded-lg bg-[#6E1414] text-white text-[14px] font-semibold hover:bg-[#550E0E]"
          >
            Use photo
          </button>
        </div>
      </Modal>
    </div>
  );
}
