import { useCallback, useEffect, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  DndContext, DragOverlay, PointerSensor, pointerWithin, useDroppable, useSensor, useSensors,
  type CollisionDetection,
} from "@dnd-kit/core";
import type { SceneTokenList } from "@/studio/document/model";
import "@/styles/studio/SceneTokenDrag.css";

export type MoveSceneToken = (id: string, from: SceneTokenList, to: SceneTokenList, before?: string) => void;
export type SceneTokenDestination = { list: SceneTokenList; label: string };
export type SceneTokenSource = { id: string; list: SceneTokenList; label: string };
export type SceneTokenTarget = { list: SceneTokenList; before?: string };

export function SceneTokenDrag({ scroller, onMoveToken, children }: {
  scroller: RefObject<HTMLDivElement | null>;
  onMoveToken: MoveSceneToken;
  children: ReactNode;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const [active, setActive] = useState<SceneTokenSource | null>(null);
  const collisionDetection = useCallback<CollisionDetection>((args) => {
    const pointer = args.pointerCoordinates;
    const bounds = scroller.current?.getBoundingClientRect();
    if (!pointer || !bounds || pointer.x < bounds.left || pointer.x > bounds.right ||
      pointer.y < bounds.top || pointer.y > bounds.bottom) return [];
    const hits = pointerWithin(args);
    const chip = hits.find((hit) => typeof hit.id === "string" && hit.id.startsWith("before:"));
    return chip ? [chip] : hits;
  }, [scroller]);

  useEffect(() => {
    const viewport = scroller.current;
    if (!active || !viewport) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.deltaY || event.ctrlKey) return;
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
      viewport.scrollTop += event.deltaY * scale;
    };
    document.addEventListener("wheel", onWheel, { capture: true, passive: false });
    return () => document.removeEventListener("wheel", onWheel, true);
  }, [active, scroller]);

  return (
    <DndContext
      sensors={sensors}
      autoScroll={{
        threshold: { x: 0, y: 0.18 },
        canScroll: (element) => element === scroller.current,
      }}
      collisionDetection={collisionDetection}
      onDragStart={({ active: source }) => setActive(source.data.current as SceneTokenSource)}
      onDragCancel={() => setActive(null)}
      onDragEnd={({ active: source, over }) => {
        const moving = source.data.current as SceneTokenSource | undefined;
        const target = over?.data.current as SceneTokenTarget | undefined;
        setActive(null);
        if (moving && target) onMoveToken(moving.id, moving.list, target.list, target.before);
      }}
    >
      <div ref={scroller} className="scene-token-scroll">{children}</div>
      {createPortal(
        <DragOverlay dropAnimation={null} className="scene-token-overlay">
          {active ? <span className="scene-token-ghost" aria-hidden="true">{active.label}</span> : null}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}

export function SceneTokenDropZone({ list, className, children }: {
  list: SceneTokenList;
  className: string;
  children: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: list, data: { list } satisfies SceneTokenTarget });
  return <div ref={setNodeRef} className={className} data-token-drop-over={isOver || undefined}>{children}</div>;
}
