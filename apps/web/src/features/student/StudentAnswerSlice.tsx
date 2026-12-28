import { useEffect, useState } from 'react';
import { AnswerSlicePreview } from '@/components/CompositeQuestionView';

export function StudentAnswerSlice({ src, hiddenOnMobile }: { src: string; hiddenOnMobile: boolean }) {
  // Match the workbook's hidden md:block breakpoint before mounting the image.
  const [desktop] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
    return window.matchMedia('(min-width: 48rem)');
  });
  const [isMobile, setIsMobile] = useState(desktop ? !desktop.matches : false);
  useEffect(() => {
    if (!desktop) return;
    const update = () => setIsMobile(!desktop.matches);
    update();
    if (typeof desktop.addEventListener === 'function' && typeof desktop.removeEventListener === 'function') {
      desktop.addEventListener('change', update);
      return () => desktop.removeEventListener('change', update);
    }
    if (typeof desktop.addListener === 'function' && typeof desktop.removeListener === 'function') {
      desktop.addListener(update);
      return () => desktop.removeListener(update);
    }
  }, [desktop]);

  if (hiddenOnMobile && isMobile) return null;
  return (
    <AnswerSlicePreview
      className="mt-3.5"
      src={src}
      silentOnError={false}
      label="我的原卷作答与辅助线切片（点击放大细看当时画法）"
    />
  );
}
