import { useCallback, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
} from "@dnd-kit/core";
import { cn } from "../../../ui";
import type { SceneTokenListId } from "../model/studioDocument";

export type MoveSceneTokenFn = (
  tokenId: string,
  from: SceneTokenListId,
  to: SceneTokenListId,
  beforeTokenId?: string,
) => void;

export interface SceneTokenDestination {
  readonly list: SceneTokenListId;
  readonly label: string;
}

export interface DraggableTokenData {
  readonly id: string;
  readonly list: SceneTokenListId;
  readonly label: string;
}

export interface DroppableTokenTargetData {
  readonly list: SceneTokenListId;
  readonly beforeTokenId?: string;
}

export function SceneTokenDndContext({
  scrollerRef,
  onMoveToken,
  children,
}: {
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  readonly onMoveToken: MoveSceneTokenFn;
  readonly children: ReactNode;
}): React.JSX.Element {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const [dragging, setDragging] = useState<DraggableTokenData | null>(null);
  const collisionDetection = useCallback<CollisionDetection>((args) => {
    const hits = pointerWithin(args);
    const beforeChip = hits.find(
      (hit) => typeof hit.id === "string" && hit.id.startsWith("before:"),
    );
    return beforeChip ? [beforeChip] : hits;
  }, []);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={({ active }) => {
        const payload = active.data.current as DraggableTokenData | undefined;
        setDragging(payload ?? null);
      }}
      onDragCancel={() => setDragging(null)}
      onDragEnd={({ active, over }) => {
        const source = active.data.current as DraggableTokenData | undefined;
        const target = over?.data.current as DroppableTokenTargetData | undefined;
        setDragging(null);
        if (source && target)
          onMoveToken(source.id, source.list, target.list, target.beforeTokenId);
      }}
    >
      <div ref={scrollerRef} className="studio-scene-scroller">
        {children}
      </div>
      {typeof document !== "undefined"
        ? createPortal(
            <DragOverlay dropAnimation={null} className="studio-token-drag-overlay">
              {dragging ? (
                <span className="studio-token-drag-ghost" aria-hidden="true">
                  {dragging.label}
                </span>
              ) : null}
            </DragOverlay>,
            document.body,
          )
        : null}
    </DndContext>
  );
}

export function SceneTokenDropZone({
  list,
  className,
  children,
}: {
  readonly list: SceneTokenListId;
  readonly className?: string;
  readonly children: ReactNode;
}): React.JSX.Element {
  const { setNodeRef, isOver } = useDroppable({
    id: `zone:${list}`,
    data: { list } satisfies DroppableTokenTargetData,
  });

  return (
    <div
      ref={setNodeRef}
      data-token-drop-over={isOver || undefined}
      className={cn("studio-drop-zone", className)}
    >
      {children}
    </div>
  );
}
