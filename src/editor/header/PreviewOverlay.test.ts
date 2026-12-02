import { describe, it, expect } from 'vitest';
import {
  getPreviewPageUrl,
  resolvePreviewViewport,
  resolvePreviewPresetWidth,
  type PreviewBreakpoint,
} from './PreviewOverlay';
import { filePathToSlug } from '@/code/project/active-file-store';

describe('getPreviewPageUrl', () => {
  it('returns / for home page variants', () => {
    expect(getPreviewPageUrl('app/page.client.tsx')).toBe('/');
    expect(getPreviewPageUrl('app/page.tsx')).toBe('/');
    expect(getPreviewPageUrl('app/(marketing)/page.client.tsx')).toBe('/');
    expect(getPreviewPageUrl('app/(marketing)/(en)/page.client.tsx')).toBe('/');
  });

  it('returns the page slug for standard sub-pages', () => {
    expect(getPreviewPageUrl('app/about/page.client.tsx')).toBe('/about');
    expect(getPreviewPageUrl('app/pricing/page.tsx')).toBe('/pricing');
    expect(getPreviewPageUrl('app/services/web/page.client.tsx')).toBe('/services/web');
  });

  it('strips route groups from page URLs', () => {
    expect(getPreviewPageUrl('app/(marketing)/pricing/page.client.tsx')).toBe('/pricing');
    expect(getPreviewPageUrl('app/(shop)/(checkout)/cart/page.client.tsx')).toBe('/cart');
  });

  it('substitutes dynamic segment with activePreviewSlug for CMS pages', () => {
    expect(getPreviewPageUrl('app/blog/[slug]/page.client.tsx', 'hello-world')).toBe('/blog/hello-world');
    expect(getPreviewPageUrl('app/team/[member]/page.client.tsx', 'alex')).toBe('/team/alex');
  });

  it('falls back to raw dynamic segment if activePreviewSlug is missing', () => {
    expect(getPreviewPageUrl('app/blog/[slug]/page.client.tsx', null)).toBe('/blog/[slug]');
  });

  it('returns / for component master files', () => {
    expect(getPreviewPageUrl('components/Header.tsx')).toBe('/');
    expect(getPreviewPageUrl('components/ui/Button.tsx')).toBe('/');
  });

  it('substitutes multiple dynamic segments with routeParams', () => {
    expect(
      getPreviewPageUrl('app/gallery/[category]/[placement]/page.client.tsx', null, {
        category: 'men',
        placement: 'chest',
      })
    ).toBe('/gallery/men/chest');

    expect(
      getPreviewPageUrl('app/gallery/[:category]/[:placement]/page.client.tsx', null, {
        category: 'women',
        placement: 'arm',
      })
    ).toBe('/gallery/women/arm');
  });

  it('handles routeParams with colon-prefixed keys', () => {
    expect(
      getPreviewPageUrl('app/gallery/[category]/[placement]/page.client.tsx', null, {
        ':category': 'tattoos',
        ':placement': 'back',
      })
    ).toBe('/gallery/tattoos/back');
  });

  it('returns template preview route for LayoutClient files', () => {
    expect(getPreviewPageUrl('app/(marketing)/LayoutClient.tsx')).toBe('/__template_preview/marketing');
  });
});

describe('filePathToSlug route group stripping', () => {
  it('strips single and multiple route groups', () => {
    expect(filePathToSlug('app/(marketing)/pricing/page.client.tsx')).toBe('pricing');
    expect(filePathToSlug('app/(group1)/(group2)/pricing/page.client.tsx')).toBe('pricing');
    expect(filePathToSlug('app/(group1)/(group2)/page.client.tsx')).toBe('home');
  });
});

describe('resolvePreviewViewport and resolvePreviewPresetWidth', () => {
  it('highlights desktop when switching tablet -> desktop (1440px) on a classic 1600px desktop page', () => {
    const classic1600: PreviewBreakpoint[] = [
      { id: 'desktop', width: 1600, isPrimary: true },
      { id: 'tablet', width: 810 },
      { id: 'mobile', width: 390 },
    ];

    const tabletW = resolvePreviewPresetWidth('tablet', classic1600);
    expect(tabletW).toBe(810);
    expect(resolvePreviewViewport(tabletW, classic1600)).toBe('tablet');

    const desktopW = resolvePreviewPresetWidth('desktop', classic1600);
    expect(desktopW).toBe(1440);
    expect(resolvePreviewViewport(desktopW, classic1600)).toBe('desktop');

    const mobileW = resolvePreviewPresetWidth('mobile', classic1600);
    expect(mobileW).toBe(390);
    expect(resolvePreviewViewport(mobileW, classic1600)).toBe('mobile');

    expect(resolvePreviewViewport(700, classic1600)).toBe('tablet');
    expect(resolvePreviewViewport(811, classic1600)).toBe('desktop');
    expect(resolvePreviewViewport(1600, classic1600)).toBe('desktop');
  });

  it('keeps preset clicks inside classic 1440 / 768 / 375 breakpoints', () => {
    const classic768: PreviewBreakpoint[] = [
      { id: 'desktop', width: 1440, isPrimary: true },
      { id: 'tablet', width: 768 },
      { id: 'mobile', width: 375 },
    ];

    expect(resolvePreviewPresetWidth('mobile', classic768)).toBe(375);
    expect(resolvePreviewViewport(375, classic768)).toBe('mobile');

    expect(resolvePreviewPresetWidth('tablet', classic768)).toBe(768);
    expect(resolvePreviewViewport(768, classic768)).toBe('tablet');

    expect(resolvePreviewPresetWidth('desktop', classic768)).toBe(1440);
    expect(resolvePreviewViewport(1440, classic768)).toBe('desktop');
  });

  it('respects start-model default ladder boundaries', () => {
    const startDefault: PreviewBreakpoint[] = [
      { id: 'desktop', width: 1200, isPrimary: true },
      { id: 'tablet', width: 1199, designWidth: 810 },
      { id: 'mobile', width: 809, designWidth: 390 },
    ];

    expect(resolvePreviewViewport(809, startDefault)).toBe('mobile');
    expect(resolvePreviewViewport(810, startDefault)).toBe('tablet');
    expect(resolvePreviewViewport(1199, startDefault)).toBe('tablet');
    expect(resolvePreviewViewport(1200, startDefault)).toBe('desktop');

    expect(resolvePreviewPresetWidth('desktop', startDefault)).toBe(1440);
    expect(resolvePreviewPresetWidth('tablet', startDefault)).toBe(810);
    expect(resolvePreviewPresetWidth('mobile', startDefault)).toBe(390);
  });

  it('bumps desktop preset width when start-model tablet band extends past 1440px', () => {
    const startWideDesktop: PreviewBreakpoint[] = [
      { id: 'desktop', width: 1600, isPrimary: true },
      { id: 'tablet', width: 1599, designWidth: 810 },
      { id: 'mobile', width: 809, designWidth: 390 },
    ];

    const desktopW = resolvePreviewPresetWidth('desktop', startWideDesktop);
    expect(desktopW).toBe(1600);
    expect(resolvePreviewViewport(desktopW, startWideDesktop)).toBe('desktop');
    expect(resolvePreviewViewport(1440, startWideDesktop)).toBe('tablet');
  });

  it('falls back to default breakpoint starts for single-viewport or empty configs', () => {
    const singleDesktop: PreviewBreakpoint[] = [{ id: 'desktop', width: 1600, isPrimary: true }];

    for (const vps of [singleDesktop, [] as PreviewBreakpoint[]]) {
      expect(resolvePreviewViewport(390, vps)).toBe('mobile');
      expect(resolvePreviewViewport(810, vps)).toBe('tablet');
      expect(resolvePreviewViewport(1440, vps)).toBe('desktop');
    }
  });
});
