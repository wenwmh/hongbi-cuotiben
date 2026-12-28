import { useEffect, useState } from 'react';
import { AnswerSlicePreview } from '@/components/CompositeQuestionView';

export function StudentAnswerSlice({ src, hiddenOnMobile }: { src: string; hiddenOnMobile: boolean }) {
  // Match the workbook's hidden md:block breakpoint before mounting the image.
  const [mobile] = useState(() => window.matchMedia('(width < 48rem)'));
  const [isMobile, setIsMobile] = useState(mobile.matches);
  useEffect(() => {
    const update = () => setIsMobile(mobile.matches);
    mobile.addEventListener('change', update);
    update();
    return () => mobile.removeEventListener('change', update);
  }, [mobile]);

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
