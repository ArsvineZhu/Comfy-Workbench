import { Loader2 } from "lucide-react";
import { resolveBackendUrl } from "@/api/http";
import {
  galleryImageCheck,
  mediaItemId,
  mediaItemKnownVerdict,
  type StudioMediaItem,
} from "@/api/media";
import { SafeImage } from "@/components/SafeImage";
import { cn } from "@/lib/utils";

interface StudioMediaGridProps {
  items: StudioMediaItem[];
  onSelect: (item: StudioMediaItem) => void;
  disabled?: boolean;
  busyItemId?: string | null;
  showLabel?: boolean;
  eagerCount?: number;
  className?: string;
}

export function StudioMediaGrid({
  items,
  onSelect,
  disabled = false,
  busyItemId = null,
  showLabel = false,
  eagerCount = 0,
  className,
}: StudioMediaGridProps) {
  return (
    <div className={cn("grid grid-cols-3 gap-2 sm:grid-cols-5", className)}>
      {items.map((item, index) => {
        const id = mediaItemId(item);
        const check = galleryImageCheck(item);
        return (
          <button
            key={id}
            type="button"
            disabled={disabled || busyItemId !== null}
            onClick={() => onSelect(item)}
            title={item.name}
            aria-label={item.name}
            className="group relative aspect-square overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] hover:border-[var(--geist-blue)] disabled:opacity-60 cursor-pointer"
          >
            <SafeImage
              src={resolveBackendUrl(item.thumbUrl ?? item.mediaUrl ?? "")}
              nsfwKey={check?.id}
              check={check}
              knownVerdict={mediaItemKnownVerdict(item)}
              showBadge={false}
              loading={index < eagerCount ? "eager" : "lazy"}
              decoding="async"
              alt={showLabel ? "" : item.name}
              className="h-full w-full object-cover"
            />
            {showLabel ? (
              <span className="absolute inset-x-0 bottom-0 truncate bg-black/70 px-1.5 py-1 text-left text-[10px] text-white">
                {item.name}
              </span>
            ) : null}
            {busyItemId === id ? (
              <span className="absolute inset-0 flex items-center justify-center bg-black/55 text-white">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
