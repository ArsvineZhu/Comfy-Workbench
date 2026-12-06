import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "@/i18n";
import { StudioEnvironmentPopover } from "./StudioEnvironmentPopover";

describe("environment menu in the application shell", () => {
  it.each([
    ["zh-CN", "环境与模型", "离线"],
    ["en-US", "Environment & Models", "Offline"],
  ] as const)("localizes the button in %s without the Hub catalog", (locale, title, offline) => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      <I18nProvider locale={locale}>
        <StudioEnvironmentPopover
          instancesState={null}
          onSelectInstance={noop}
          onOpenCompute={noop}
          online={false}
          systemInfo={null}
          models={[]}
          jobs={[]}
          downloadingModelId={null}
          onOpenDataDir={noop}
          onChangeVisionCompute={noop}
          onDownloadModel={noop}
          onOpen={noop}
          onRefresh={noop}
        />
      </I18nProvider>,
    );
    const button = new DOMParser().parseFromString(html, "text/html").querySelector("button");
    expect(button?.getAttribute("aria-label")).toBe(title);
    expect(button?.textContent).toContain(offline);
  });
});
