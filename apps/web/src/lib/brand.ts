import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { brandConfig, DEFAULT_BRAND_CONFIG, type BrandConfig } from '@hongbi/schema';
import { api } from './api';

export const BRAND_QUERY_KEY = ['brand'] as const;

export function useBrand(): BrandConfig {
  const query = useQuery({
    queryKey: BRAND_QUERY_KEY,
    queryFn: async (): Promise<BrandConfig> => {
      try {
        const raw = await api.brand();
        const parsed = brandConfig.safeParse(raw);
        return parsed.success ? parsed.data : DEFAULT_BRAND_CONFIG;
      } catch {
        return DEFAULT_BRAND_CONFIG;
      }
    },
    initialData: DEFAULT_BRAND_CONFIG,
    initialDataUpdatedAt: 0,
    staleTime: 5 * 60_000,
    gcTime: 30 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const brand = query.data ?? DEFAULT_BRAND_CONFIG;

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = `${brand.name} — ${brand.slogan}`;
    }
  }, [brand.name, brand.slogan]);

  return brand;
}
