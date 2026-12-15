import { Boxes, FileText, History, Images, Settings, Sparkles } from "lucide-react";
import { Button, SegmentedControl } from "../../../ui";
import { useStudioText } from "../model/studioText";

export type StudioSubView = "compose" | "discover" | "gallery" | "models";

export interface StudioComposeToolbarProps {
  readonly subView: StudioSubView;
  readonly onChangeSubView: (next: StudioSubView) => void;
  readonly activeCollectionTitle?: string;
  readonly showHistoryAction: boolean;
  readonly onOpenHistory: () => void;
  readonly onOpenSettings?: () => void;
}

export function StudioComposeToolbar({
  subView,
  onChangeSubView,
  activeCollectionTitle,
  showHistoryAction,
  onOpenHistory,
  onOpenSettings,
}: StudioComposeToolbarProps): React.JSX.Element {
  const { t } = useStudioText();

  const subViewOptions: ReadonlyArray<{
    readonly value: StudioSubView;
    readonly label: string;
    readonly icon: React.ReactNode;
  }> = [
    {
      value: "compose",
      label: t("studio.compose"),
      icon: <FileText className="h-3.5 w-3.5" />,
    },
    {
      value: "discover",
      label: t("studio.discover"),
      icon: <Sparkles className="h-3.5 w-3.5" />,
    },
    {
      value: "gallery",
      label: t("studio.gallery"),
      icon: <Images className="h-3.5 w-3.5" />,
    },
    {
      value: "models",
      label: t("studio.modelLibrary"),
      icon: <Boxes className="h-3.5 w-3.5" />,
    },
  ];

  return (
    <header className="studio-navigation-row studio-views-row studio-subview-bar">
      <div className="studio-subview-bar__left">
        <SegmentedControl
          size="sm"
          value={subView}
          onValueChange={onChangeSubView}
          options={subViewOptions}
          aria-label={t("studio.subViews")}
        />
      </div>
      <div className="studio-subview-bar__right">
        {activeCollectionTitle ? (
          <span className="studio-active-col-label">{activeCollectionTitle}</span>
        ) : null}
        {showHistoryAction ? (
          <Button size="sm" variant="ghost" onClick={onOpenHistory}>
            <History className="h-3.5 w-3.5" />
            <span>{t("nav.history")}</span>
          </Button>
        ) : null}
        {onOpenSettings ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("prefs.title")}
            onClick={onOpenSettings}
          >
            <Settings className="h-3.5 w-3.5" />
          </Button>
        ) : null}
      </div>
    </header>
  );
}
