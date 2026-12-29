import { create } from 'zustand';
import { resetBasket } from './basketStore';

export type CanvasTool = 'select' | 'draw' | 'pan';

type PaperLayout = 'focus' | 'full';

function readPaperLayout() {
  try {
    const saved = window.localStorage.getItem('hb-paper-editor-layout');
    if (saved === 'focus' || saved === 'full') return saved;
  } catch {
    return undefined;
  }
}

interface WorkbenchState {
  paperLayout?: PaperLayout;
  setPaperLayout: (layout: PaperLayout) => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (v: boolean) => void;
  toggleSidebar: () => void;

  autoAdvanceOnReview: boolean;
  setAutoAdvanceOnReview: (v: boolean) => void;

  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (v: boolean) => void;

  shortcutsHelpOpen: boolean;
  setShortcutsHelpOpen: (v: boolean) => void;

  setupBannerDismissed: boolean;
  dismissSetupBanner: () => void;
  resetSessionTransientUi: () => void;

  canvasTool: CanvasTool;
  setCanvasTool: (t: CanvasTool) => void;
  showBoxes: boolean;
  toggleShowBoxes: () => void;
  showMarks: boolean;
  toggleShowMarks: () => void;
  resolution: 'preview' | 'full';
  setResolution: (r: 'preview' | 'full') => void;
}

export const useWorkbenchStore = create<WorkbenchState>((set) => ({
  paperLayout: readPaperLayout(),
  setPaperLayout: (paperLayout) => {
    set({ paperLayout });
    try {
      window.localStorage.setItem('hb-paper-editor-layout', paperLayout);
    } catch {
      // 禁用存储时仅在当前窗口生效。
    }
  },

  sidebarCollapsed: false,
  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),

  autoAdvanceOnReview: true,
  setAutoAdvanceOnReview: (autoAdvanceOnReview) => set({ autoAdvanceOnReview }),

  commandPaletteOpen: false,
  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),

  shortcutsHelpOpen: false,
  setShortcutsHelpOpen: (shortcutsHelpOpen) => set({ shortcutsHelpOpen }),

  setupBannerDismissed: false,
  dismissSetupBanner: () => set({ setupBannerDismissed: true }),
  resetSessionTransientUi: () => {
    resetBasket();
    set({
      commandPaletteOpen: false,
      shortcutsHelpOpen: false,
      setupBannerDismissed: false,
    });
  },

  canvasTool: 'select',
  setCanvasTool: (canvasTool) => set({ canvasTool }),
  showBoxes: true,
  toggleShowBoxes: () => set((s) => ({ showBoxes: !s.showBoxes })),
  showMarks: true,
  toggleShowMarks: () => set((s) => ({ showMarks: !s.showMarks })),
  resolution: 'preview',
  setResolution: (resolution) => set({ resolution }),
}));
