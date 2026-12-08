/**
 * 视频镜头的虚拟时钟：让受限的 HTML/CSS 动画按帧确定性地渲染。
 *
 * 安装后接管：
 * - requestAnimationFrame / cancelAnimationFrame：回调进入队列，只在 setTime 时用虚拟时间戳统一执行；
 * - performance.now、Date.now、无参 new Date()：返回虚拟时间（Date 以固定纪元为起点，不读真实时钟）；
 * - Web Animations（含 CSS animations）：每次 setTime 都把文档及登记的 shadow root 里的动画暂停，
 *   并把 currentTime 设为虚拟时间。镜头里的动画都在挂载时创建，因此 currentTime = t 即镜头内第 t 毫秒。
 *
 * 作者代码禁止 JS，接管 rAF / 时间函数是第二道保险（运行时自己的等待用 realRaf / realSetTimeout）。
 * 同一时刻多次 setTime 的结果一致，与之前 seek 到哪里、真实时间过了多久无关。
 */

/** 虚拟 Date 的纪元：2026-01-01T00:00:00Z（固定值，不随真实时间变化） */
export const VIRTUAL_EPOCH = Date.UTC(2026, 0, 1);

type Win = Window & typeof globalThis;

export interface VirtualClock {
  /** 当前虚拟时间（毫秒，镜头内） */
  readonly time: number;
  /** 跳到虚拟时间 ms：执行排队的 rAF 回调，再同步所有动画 */
  setTime(ms: number): void;
  /** 额外登记需要同步动画的根（镜头内容在 shadow root 里） */
  addRoot(root: DocumentOrShadowRoot): void;
  /** 安装前的真实 rAF（没有时退回 setTimeout），供运行时等待绘制 */
  realRaf(cb: () => void): void;
  realSetTimeout(cb: () => void, ms: number): void;
  uninstall(): void;
}

interface AnimLike {
  pause(): void;
  currentTime: number | null | CSSNumberish;
}

export function installVirtualClock(win: Win): VirtualClock {
  let time = 0;
  let seq = 0;
  const queue = new Map<number, FrameRequestCallback>();
  const roots = new Set<DocumentOrShadowRoot>();

  const origRaf = win.requestAnimationFrame?.bind(win);
  const origCaf = win.cancelAnimationFrame?.bind(win);
  const origSetTimeout = win.setTimeout.bind(win);
  const perf = win.performance;
  const origNowDesc = perf ? Object.getOwnPropertyDescriptor(perf, 'now') : undefined;
  const RealDate = win.Date;

  win.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = ++seq;
    queue.set(id, cb);
    return id;
  };
  win.cancelAnimationFrame = (id: number): void => {
    queue.delete(id);
  };
  if (perf) Object.defineProperty(perf, 'now', { configurable: true, writable: true, value: () => time });

  class VirtualDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(VIRTUAL_EPOCH + time);
      else super(...(args as [string | number | Date]));
    }
    static now(): number {
      return VIRTUAL_EPOCH + time;
    }
  }
  win.Date = VirtualDate as DateConstructor;

  const animations = (): AnimLike[] => {
    const set = new Set<AnimLike>();
    const all: DocumentOrShadowRoot[] = [win.document, ...roots];
    for (const r of all) {
      try {
        for (const a of (r.getAnimations?.() ?? []) as unknown as AnimLike[]) set.add(a);
      } catch {
        /* 旧环境没有 getAnimations */
      }
    }
    return [...set];
  };

  const clock: VirtualClock = {
    get time() {
      return time;
    },
    setTime(ms) {
      time = Number.isFinite(ms) && ms > 0 ? ms : 0;
      // 只执行这一刻之前排队的回调；回调里再请求的帧留到下一次 setTime
      const due = [...queue.values()];
      queue.clear();
      for (const cb of due) {
        try {
          cb(time);
        } catch {
          /* 单个回调出错不影响其余帧 */
        }
      }
      for (const a of animations()) {
        try {
          a.pause();
          a.currentTime = time;
        } catch {
          /* 已结束或被移除的动画 */
        }
      }
    },
    addRoot(root) {
      roots.add(root);
    },
    realRaf(cb) {
      if (origRaf) origRaf(() => cb());
      else origSetTimeout(cb, 16);
    },
    realSetTimeout(cb, ms) {
      origSetTimeout(cb, ms);
    },
    uninstall() {
      queue.clear();
      roots.clear();
      if (origRaf) win.requestAnimationFrame = origRaf;
      if (origCaf) win.cancelAnimationFrame = origCaf;
      if (perf) {
        if (origNowDesc) Object.defineProperty(perf, 'now', origNowDesc);
        else delete (perf as unknown as { now?: unknown }).now;
      }
      win.Date = RealDate;
    },
  };
  return clock;
}

/** 帧号 → 镜头内毫秒（整数帧，向下取整到 0 以上） */
export const frameToMs = (frame: number, fps: number): number => (Math.max(0, Math.floor(frame)) * 1000) / fps;
