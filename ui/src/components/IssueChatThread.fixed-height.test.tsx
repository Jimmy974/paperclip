// @vitest-environment jsdom

// toppan fork: the UK Chatbot page embeds IssueChatThread with `fixedHeight`.
// Upstream pruned IssueChatThread.test.tsx (#22679), which carried the fork's
// fixed-height test, so it lives here on its own.

import { act, forwardRef, useImperativeHandle } from "react";
import type { ComponentProps, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { IssueChatThread } from "./IssueChatThread";

vi.mock("@/context/CompanyContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/context/CompanyContext")>()),
  useCompany: () => ({ selectedCompany: null }),
}));

vi.mock("../api/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/auth")>();
  return { ...actual, authApi: { ...actual.authApi, getSession: () => new Promise(() => {}) } };
});

vi.mock("@assistant-ui/react", () => ({
  AssistantRuntimeProvider: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useAui: () => ({ thread: () => ({ append: vi.fn(async () => undefined) }) }),
}));

vi.mock("./transcript/useLiveRunTranscripts", () => ({
  useLiveRunTranscripts: () => ({ transcriptByRun: new Map(), hasOutputForRun: () => false }),
}));

vi.mock("./MarkdownBody", () => ({
  MarkdownBody: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock("./MarkdownEditor", () => ({
  MarkdownEditor: forwardRef(({ value = "" }: { value?: string }, ref) => {
    useImperativeHandle(ref, () => ({ focus: () => undefined }));
    return <textarea aria-label="Issue chat editor" value={value} readOnly />;
  }),
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("../hooks/usePaperclipIssueRuntime", () => ({
  usePaperclipIssueRuntime: () => ({}),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("IssueChatThread fixedHeight", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  function render(props: Partial<ComponentProps<typeof IssueChatThread>>) {
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <IssueChatThread
              comments={[]}
              linkedRuns={[]}
              timelineEvents={[]}
              liveRuns={[]}
              onAdd={async () => {}}
              showComposer={false}
              enableLiveTranscriptPolling={false}
              {...props}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    const threadRoot = container.querySelector('[data-testid="thread-root"]') as HTMLDivElement | null;
    const viewport = container.querySelector('[data-testid="thread-viewport"]') as HTMLDivElement | null;
    // The outermost element IssueChatThread renders inside the mocked runtime provider.
    const maskSelector = ANALYTICS_MASK_CLASS.split(/\s+/).map((name) => `.${name}`).join("");
    const outer = threadRoot?.closest(maskSelector) as HTMLDivElement | null;
    return { root, threadRoot, viewport, outer };
  }

  it("does not use an internal scrollbox by default and keeps the analytics mask", () => {
    const { root, threadRoot, viewport, outer } = render({});
    expect(threadRoot?.className ?? "").not.toContain("flex-1");
    expect(viewport?.className ?? "").not.toContain("overflow-y-auto");
    expect(outer?.className).toContain("space-y-4");
    act(() => root.unmount());
  });

  it("restores the scroll container when fixedHeight is set, still masked for analytics", () => {
    const { root, threadRoot, viewport, outer } = render({ fixedHeight: true });
    expect(threadRoot?.className).toContain("flex-1");
    expect(threadRoot?.className).toContain("min-h-0");
    expect(viewport?.className).toContain("flex-1");
    expect(viewport?.className).toContain("min-h-0");
    expect(viewport?.className).toContain("overflow-y-auto");
    expect(outer?.className).toContain("h-full");
    expect(outer?.className).not.toContain("space-y-4");
    act(() => root.unmount());
  });
});
