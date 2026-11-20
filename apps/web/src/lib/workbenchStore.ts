import { create } from 'zustand';

export type CanvasTool = 'select' | 'draw' | 'pan';

interface WorkbenchState {
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (v: boolean) => void;
  toggleSidebar: () => void;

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
  sidebarCollapsed: false,
  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),

  canvasTool: 'select',
  setCanvasTool: (canvasTool) => set({ canvasTool }),
  showBoxes: true,
  toggleShowBoxes: () => set((s) => ({ showBoxes: !s.showBoxes })),
  showMarks: true,
  toggleShowMarks: () => set((s) => ({ showMarks: !s.showMarks })),
  resolution: 'preview',
  setResolution: (resolution) => set({ resolution }),
}));
