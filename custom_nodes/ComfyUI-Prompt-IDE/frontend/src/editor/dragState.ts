import { shallowRef, type ShallowRef } from "vue";

const RECENT_DRAG_GUARD_MS = 140;

export interface DragChannel<Source, DropTarget> {
  drag: ShallowRef<Source | null>;
  drop: ShallowRef<DropTarget | null>;
  start(source: Source): void;
  setDrop(target: DropTarget | null, equals?: (left: DropTarget, right: DropTarget) => boolean): void;
  end(): void;
  wasRecentlyDragged(): boolean;
}

export function createDragChannel<Source, DropTarget>(cloneSource: (source: Source) => Source): DragChannel<Source, DropTarget> {
  const drag = shallowRef<Source | null>(null);
  const drop = shallowRef<DropTarget | null>(null);
  let lastDragEndAt = -Infinity;

  return {
    drag,
    drop,
    start(source) {
      drag.value = cloneSource(source);
      drop.value = null;
    },
    setDrop(target, equals) {
      const current = drop.value;
      if (current === target) return;
      if (current !== null && target !== null && equals?.(current, target)) return;
      drop.value = target;
    },
    end() {
      if (drag.value !== null || drop.value !== null) {
        lastDragEndAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      }
      drag.value = null;
      drop.value = null;
    },
    wasRecentlyDragged() {
      if (drag.value !== null) return true;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      return now - lastDragEndAt < RECENT_DRAG_GUARD_MS;
    },
  };
}
