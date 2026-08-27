import { describe, expect, it } from 'vitest';
import {
  mergeChromeRegions,
  shouldHideForCapture,
  type FixedChromeRegion,
} from '../src/features/capture/pageDom';

function mockRect(
  element: HTMLElement,
  rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height' | 'right' | 'bottom'>,
): void {
  element.getBoundingClientRect = () =>
    ({
      x: rect.left,
      y: rect.top,
      ...rect,
      toJSON: () => rect,
    }) as DOMRect;
}

describe('shouldHideForCapture', () => {
  it('左の高い固定メニューは隠さない判定', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

    const nav = document.createElement('nav');
    nav.style.position = 'fixed';
    mockRect(nav, { left: 0, top: 0, width: 260, height: 800, right: 260, bottom: 800 });
    document.body.appendChild(nav);

    expect(shouldHideForCapture(nav)).toBe(false);
    nav.remove();
  });

  it('上端の広い固定ヘッダは隠す判定', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

    const header = document.createElement('header');
    header.style.position = 'fixed';
    mockRect(header, { left: 0, top: 0, width: 1280, height: 64, right: 1280, bottom: 64 });
    document.body.appendChild(header);

    expect(shouldHideForCapture(header)).toBe(true);
    header.remove();
  });

  it('通常の static 要素は隠さない', () => {
    const div = document.createElement('div');
    div.style.position = 'static';
    mockRect(div, { left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200 });
    document.body.appendChild(div);

    expect(shouldHideForCapture(div)).toBe(false);
    div.remove();
  });
});

describe('mergeChromeRegions', () => {
  it('小さい領域が親に含まれる場合は落とす', () => {
    const regions: FixedChromeRegion[] = [
      { x: 0, y: 0, width: 240, height: 800, kind: 'side-left' },
      { x: 8, y: 20, width: 200, height: 40, kind: 'other' },
    ];
    const merged = mergeChromeRegions(regions);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.kind).toBe('side-left');
  });
});
