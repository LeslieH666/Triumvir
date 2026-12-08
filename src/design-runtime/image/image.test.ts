import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImageComposition } from '@shared/design/types';
import { startPreview } from '../main';
import { approxMeasure, compositionToSvg, hitLayer, regionRect, wrapText } from './compose';
import { sanitizeSvg } from './sanitizeSvg';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

export const COMPOSITION: ImageComposition = {
  width: 800,
  height: 600,
  background: '#102030',
  layers: [
    { id: 'bg', kind: 'ai', x: 0, y: 0, width: 800, height: 600, opacity: 1, blendMode: 'normal', prompt: '夜空', referenceAssetIds: [], resultAssetId: 'a-bg' },
    { id: 'pending', kind: 'ai', x: 600, y: 20, width: 180, height: 120, opacity: 1, blendMode: 'normal', prompt: '月亮', referenceAssetIds: [] },
    {
      id: 'logo', kind: 'svg', x: 40, y: 40, width: 120, height: 120, opacity: 0.8, blendMode: 'screen',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" onload="alert(1)"><script>alert(1)</script><circle cx="5" cy="5" r="4" fill="#fff"/></svg>',
    },
    {
      id: 'title', kind: 'text', x: 40, y: 400, width: 300, height: 120, opacity: 1, blendMode: 'multiply',
      text: '星河 Launch party tonight', fontFamily: 'Inter, "PingFang SC"', fontSize: 40, fontWeight: 700, color: '#ffffff', align: 'center',
    },
    { id: 'photo', kind: 'image', x: 500, y: 300, width: 200, height: 200, opacity: 0.5, blendMode: 'overlay', assetId: 'a-photo' },
  ],
};

const ASSETS = { 'a-bg': PNG, 'a-photo': PNG };

describe('合成规则（compositionToSvg）', () => {
  it('分层合成快照：位置、尺寸、不透明度、混合模式、占位、净化、文字排版', () => {
    expect(compositionToSvg(COMPOSITION, ASSETS, approxMeasure)).toMatchSnapshot();
  });

  it('缺资产或资产不是 data:image 时画占位，不引用外部 URL', () => {
    const svg = compositionToSvg(COMPOSITION, { 'a-bg': 'https://evil.example/x.png', 'a-photo': 'javascript:alert(1)' }, approxMeasure);
    expect(svg).not.toContain('evil.example');
    expect(svg).not.toContain('javascript:');
    expect(svg).toContain('素材缺失');
    expect(svg).toContain('图片加载中');
    expect(svg).toContain('AI 图层待生成');
  });

  it('文字内容与字体名被转义，不能注入标签或属性', () => {
    const svg = compositionToSvg(
      {
        width: 100, height: 100,
        layers: [{ id: 'x"><script>', kind: 'text', x: 0, y: 0, width: 100, height: 100, opacity: 1, blendMode: 'normal',
          text: '</text><script>alert(1)</script>', fontFamily: 'a"; onload="x', fontSize: 12, color: 'red' }],
      },
      {},
      approxMeasure,
    );
    expect(svg).not.toMatch(/<script/i);
    expect(svg).not.toContain('onload="');
    expect(svg).toContain('fill="#000000"'); // 非十六进制颜色回退
  });

  it('非法混合模式和越界不透明度被规范化', () => {
    const svg = compositionToSvg(
      { width: 10, height: 10, layers: [{ id: 'a', kind: 'image', assetId: 'p', x: 0, y: 0, width: 10, height: 10, opacity: 7, blendMode: 'color-burn' as never }] },
      { p: PNG },
    );
    expect(svg).not.toContain('opacity=');
    expect(svg).not.toContain('mix-blend-mode');
  });
});

describe('文字断行', () => {
  it('拉丁文按词、中日韩按字，显式换行保留', () => {
    const font = '400 10px sans-serif'; // 拉丁 5.6px/字，中文 10px/字
    expect(wrapText('hello world foo', 40, font, approxMeasure)).toEqual(['hello', 'world', 'foo']);
    expect(wrapText('一二三四五六', 30, font, approxMeasure)).toEqual(['一二三', '四五六']);
    expect(wrapText('a\nb', 100, font, approxMeasure)).toEqual(['a', 'b']);
    expect(wrapText('abcdefghij', 20, font, approxMeasure)).toEqual(['abc', 'def', 'ghi', 'j']);
  });
});

describe('svg 图层净化', () => {
  it('去掉脚本、事件、外链与 foreignObject，补 viewBox', () => {
    const out = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="20" height="10" onclick="x()">' +
        '<script>alert(1)</script><foreignObject><div>hi</div></foreignObject>' +
        '<a href="javascript:alert(1)"><rect width="5" height="5" onmouseover="x()"/></a>' +
        '<image xlink:href="https://evil.example/a.png"/><use href="#ok"/>' +
        '<rect style="fill:url(https://evil.example/f)"/><rect fill="url(#grad)"/>' +
        '<style>@import url(https://evil.example/s.css);</style>' +
        '<set attributeName="href" to="javascript:alert(1)"/></svg>',
    );
    expect(out).not.toMatch(/script|foreignObject|onclick|onmouseover|evil\.example|javascript|<set|@import/i);
    expect(out).toContain('href="#ok"');
    expect(out).toContain('fill="url(#grad)"');
    expect(out).toContain('viewBox="0 0 20 10"');
  });

  it('不是 svg 根元素、解析失败或含 DOCTYPE 时返回空串', () => {
    expect(sanitizeSvg('<html><body/></html>')).toBe('');
    expect(sanitizeSvg('<svg xmlns="http://www.w3.org/2000/svg"><g></svg>')).toBe('');
    expect(sanitizeSvg('<!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg"/>')).toBe('');
    expect(sanitizeSvg('<svg><rect/></svg>')).toBe(''); // 缺命名空间
  });
});

describe('命中与框选区域', () => {
  it('点选取最上层图层，画布外为空', () => {
    expect(hitLayer(COMPOSITION, 550, 350)?.id).toBe('photo');
    expect(hitLayer(COMPOSITION, 10, 10)?.id).toBe('bg');
    expect(hitLayer(COMPOSITION, 900, 10)).toBeNull();
  });

  it('区域限定在目标图层与画布交集内并取整；过小返回 null', () => {
    const photo = COMPOSITION.layers[4];
    expect(regionRect(COMPOSITION, photo, { x: 450.4, y: 320.2 }, { x: 610.7, y: 900 })).toEqual({ x: 500, y: 320, width: 111, height: 180 });
    expect(regionRect(COMPOSITION, photo, { x: 520, y: 320 }, { x: 522, y: 400 })).toBeNull();
    const off = { ...photo, x: 700, y: 500 }; // 超出画布的部分被裁掉
    expect(regionRect(COMPOSITION, off, { x: 0, y: 0 }, { x: 2000, y: 2000 })).toEqual({ x: 700, y: 500, width: 100, height: 100 });
  });
});

/** 嵌在父窗口里的假 window */
function fakeWin(boot?: unknown): { win: Window; parent: { postMessage: ReturnType<typeof vi.fn> }; dispatch(data: unknown, source: unknown): void } {
  const parent = { postMessage: vi.fn() };
  const listeners = new Set<(e: MessageEvent) => void>();
  const win = {
    parent,
    __DESIGN_BOOT__: boot,
    addEventListener: (_: string, l: (e: MessageEvent) => void) => listeners.add(l),
    removeEventListener: (_: string, l: (e: MessageEvent) => void) => listeners.delete(l),
  } as unknown as Window;
  return { win, parent, dispatch: (data, source) => listeners.forEach((l) => l({ data, source } as MessageEvent)) };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const pointer = (el: Element, type: string, x: number, y: number): void => {
  el.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true }));
};

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  document.body.replaceChildren();
});

describe('图片预览的消息协议', () => {
  it('只接受父窗口发来的 render-image（防伪），渲染合成后的 SVG', async () => {
    const { win, dispatch } = fakeWin();
    const root = document.createElement('div');
    stop = startPreview(win, root, { measure: approxMeasure });
    dispatch({ type: 'render-image', composition: COMPOSITION, assets: ASSETS }, { postMessage() {} });
    await flush();
    expect(root.querySelector('svg')).toBeNull();
    dispatch({ type: 'render-image', composition: { width: 'x' }, assets: {} }, win.parent);
    await flush();
    expect(root.querySelector('svg')).toBeNull();
    dispatch({ type: 'render-image', composition: COMPOSITION, assets: ASSETS }, win.parent);
    await flush();
    expect(root.querySelectorAll('[data-layer-id]')).toHaveLength(5);
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('.di-stage')?.getAttribute('style')).toContain('width: 800px');
  });

  it('pick 工具：点击回传最上层图层；none 工具不回传', async () => {
    const { win, parent, dispatch } = fakeWin();
    const root = document.createElement('div');
    document.body.appendChild(root);
    stop = startPreview(win, root, { measure: approxMeasure });
    dispatch({ type: 'render-image', composition: COMPOSITION, assets: ASSETS }, win.parent);
    await flush();
    parent.postMessage.mockClear();
    pointer(root.querySelector('.di-overlay')!, 'pointerdown', 550, 350);
    expect(parent.postMessage).not.toHaveBeenCalled();

    dispatch({ type: 'render-image', composition: COMPOSITION, assets: ASSETS, tool: 'pick' }, win.parent);
    await flush();
    pointer(root.querySelector('.di-overlay')!, 'pointerdown', 550, 350);
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'pick-layer', layerId: 'photo' }, '*');
  });

  it('region 工具：在选中图层内拖出矩形，回传整数区域', async () => {
    const { win, parent, dispatch } = fakeWin();
    const root = document.createElement('div');
    document.body.appendChild(root);
    stop = startPreview(win, root, { measure: approxMeasure });
    dispatch({ type: 'render-image', composition: COMPOSITION, assets: ASSETS, tool: 'region', selectedLayerId: 'photo' }, win.parent);
    await flush();
    parent.postMessage.mockClear();
    const overlay = root.querySelector('.di-overlay')!;
    pointer(overlay, 'pointerdown', 520.5, 310);
    pointer(overlay, 'pointermove', 600, 400);
    pointer(overlay, 'pointerup', 760.2, 420.6);
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'region', layerId: 'photo', rect: { x: 520, y: 310, width: 180, height: 111 } }, '*');
    expect((root.querySelector('.di-region') as HTMLElement).hidden).toBe(false);
  });

  it('export-image svg 返回与预览相同的 SVG；未渲染时返回错误', async () => {
    const { win, parent, dispatch } = fakeWin();
    const root = document.createElement('div');
    stop = startPreview(win, root, { measure: approxMeasure });
    dispatch({ type: 'export-image', requestId: 'r0', format: 'svg' }, win.parent);
    expect(parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'export-result', requestId: 'r0', error: expect.any(String) }), '*');
    dispatch({ type: 'render-image', composition: COMPOSITION, assets: ASSETS }, win.parent);
    await flush();
    dispatch({ type: 'export-image', requestId: 'r1', format: 'svg' }, win.parent);
    await flush();
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      { type: 'export-result', requestId: 'r1', format: 'svg', data: compositionToSvg(COMPOSITION, ASSETS, approxMeasure) },
      '*',
    );
  });

  it('__DESIGN_BOOT__.image：直接渲染并暴露 __DESIGN_IMAGE__ 供主进程导出', async () => {
    const { win } = fakeWin({ image: { composition: COMPOSITION, assets: ASSETS } });
    const root = document.createElement('div');
    stop = startPreview(win, root, { measure: approxMeasure });
    expect(win.__DESIGN_IMAGE__).toBeDefined();
    await flush();
    expect(win.__DESIGN_IMAGE__!.svg()).toBe(compositionToSvg(COMPOSITION, ASSETS, approxMeasure));
  });
});
