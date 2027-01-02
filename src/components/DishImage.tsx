import { useEffect, useState } from 'react';
import { DISH_IMAGES_BASE_URL, normalizeDishImageUrl } from '../demoData';
import { MenuItem, Station } from '../types';
import { stationMeta } from '../lib/stations';

function optimizeRemoteImageUrl(url: string): string {
  // Auto-apply fast CDN format/quality/resize transforms for Cloudinary URLs that don't already have them
  if (url.includes('res.cloudinary.com/') && url.includes('/image/upload/') && !url.includes('/image/upload/f_auto')) {
    return url.replace('/image/upload/', '/image/upload/f_auto,q_auto,w_480,c_limit/');
  }
  return url;
}

interface DishImageProps {
  item: Pick<MenuItem, 'name' | 'image' | 'imageAlt' | 'category' | 'code'>;
  sizes: string;
  className?: string;
  rounded?: string;
  variant: 'tile' | 'thumb' | 'hero';
  priority?: 'high' | 'auto';
}

function getInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'CB';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

export function DishImage({
  item,
  sizes,
  className = '',
  rounded = '',
  variant,
  priority = 'auto',
}: DishImageProps) {
  const [errored, setErrored] = useState(false);

  const imageSrc = normalizeDishImageUrl(item.image);
  useEffect(() => {
    setErrored(false);
  }, [imageSrc]);
  const showFallback = !imageSrc || errored;

  if (!showFallback && imageSrc) {
    const displaySrc = optimizeRemoteImageUrl(imageSrc);
    const isDemoCatalogJpg = imageSrc.startsWith(DISH_IMAGES_BASE_URL) && /\.jpg$/i.test(imageSrc);
    const stem = isDemoCatalogJpg ? imageSrc.replace(/\.jpg$/i, '') : '';
    const srcSet = isDemoCatalogJpg ? `${stem}-400.jpg 400w, ${imageSrc} 800w` : undefined;
    return (
      <div className={`bg-[#F2E9D8] overflow-hidden ${rounded} ${className}`}>
        <img
          src={displaySrc}
          srcSet={srcSet}
          sizes={srcSet ? sizes : undefined}
          width={800}
          height={533}
          alt={item.imageAlt || item.name}
          loading={priority === 'high' ? 'eager' : 'lazy'}
          fetchPriority={priority === 'high' ? 'high' : undefined}
          decoding="async"
          onError={() => setErrored(true)}
          className="w-full h-full object-cover block"
          style={{ objectPosition: '50% 50%' }}
        />
      </div>
    );
  }

  if (variant === 'thumb') {
    return (
      <div
        role="img"
        aria-label={`${item.name}, no photo`}
        className={`bg-[#F2E9D8] flex items-center justify-center overflow-hidden select-none ${rounded} ${className}`}
      >
        <span className="font-serif font-semibold text-[16px] leading-none text-[#2B1B12]">
          {getInitials(item.name)}
        </span>
      </div>
    );
  }

  return (
    <div
      role="img"
      aria-label={`${item.name}, no photo`}
      className={`bg-[#F2E9D8] flex flex-col items-center justify-center text-center p-3 overflow-hidden select-none ${rounded} ${className}`}
    >
      <span className="w-6 h-[2px] bg-[#6E1414] shrink-0" />
      <span className="mt-2 font-serif font-semibold italic text-[17px] leading-[21px] text-[#2B1B12] line-clamp-3">
        {item.name}
      </span>
      <span className="mt-1.5 font-sans font-semibold text-[10px] leading-none tracking-[0.1em] uppercase text-[#6B584C]">
        {/^[0-9a-f-]{20,}$/i.test(item.category || '') ? item.code || 'MENU' : item.category}
      </span>
    </div>
  );
}

export function StationChip({ station }: { station: Station }) {
  const meta = stationMeta(station);
  const Icon = meta.icon;
  return (
    <span
      className="absolute top-2 left-2 z-10 h-[22px] px-2 rounded-full border border-[#E3D5BE] inline-flex items-center gap-1 text-[11px] font-semibold text-[#2B1B12] pointer-events-none"
      style={{ backgroundColor: 'rgba(255, 255, 255, 0.92)' }}
    >
      <Icon className="w-3 h-3 text-[#6E1414]" />
      <span>{meta.label}</span>
    </span>
  );
}
