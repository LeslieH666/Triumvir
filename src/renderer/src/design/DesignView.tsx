/**
 * 「设计」工作视图：左侧项目列表与简报，中间设计画布与生成操作坞，右侧选中卡片的本地调整。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import './design.css';
import type { DesignExportFormat } from '@shared/design/types';
import { Banner, Button, Icon, IconButton, Pill, Section, isComposing, usePersisted } from '../ui';
import { hasModKey } from '../platform';
import { designApi } from './api';
import { BriefPanel } from './BriefPanel';
import { DesignCanvas } from './DesignCanvas';
import { DesignCtx, ORIGIN_LABELS, routeLabel, type DesignCtxValue, type DesignTarget, type GenState, type ImageTarget, type VideoTarget } from './context';
import { TimelinePanel } from './TimelinePanel';
import { VIDEO_ORIGIN_LABELS, findVideo } from './videoOps';
import { AssetLibrary } from './AssetLibrary';
import { LayerPanel } from './LayerPanel';
import type { ImageTool } from './previewMessages';
import {
  IMAGE_ORIGIN_LABELS,
  findImage,
  forkImagePatch,
  moveLayerPatch,
  removeLayerPatch,
  replaceLayerAssetPatch,
  setLayerPatch,
  type LayerChanges,
} from './imageOps';
import {
  commit,
  createProject,
  knownAssets,
  loadProjects,
  openProject,
  redo,
  removeProject,
  renameProject,
  setDesignError,
  undo,
  useDesign,
} from './designStore';
import { GenerateBar } from './GenerateBar';
import { BrandPanel, CardNotes, SlidesPanel } from './P4Panels';
import { ReviewControl, ReviewDetails } from './Reviews';
import { WorkflowControl } from './WorkflowPanel';
import { isReviewable } from './p4Ops';
import { Inspector } from './Inspector';
import { MixDialog } from './MixDialog';
import { ZeroQuota } from './ZeroQuota';
import {
  addGroupPatch,
  blockLabel,
  findCandidate,
  forkCardPatch,
  removeAnnotationPatch,
  removeCardPatch,
  resolveAnnotationPatch,
  specPatch,
} from './ops';

const EXPORT_LABELS: Record<DesignExportFormat, string> = { html: 'HTML 原型', react: 'React 项目', png: 'PNG 图片', svg: 'SVG 图片', mp4: 'MP4 视频', webm: 'WebM 视频', pdf: 'PDF 幻灯片', 'tokens-json': '品牌 Tokens JSON' };

const typingIn = (t: EventTarget | null): boolean =>
  t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));

interface Props {
  /** 视图可见（隐藏时不响应快捷键） */
  active?: boolean;
  /** 收起左侧的设计项目栏（由工具栏左上角的侧栏按钮控制） */
  sideCollapsed?: boolean;
  /** 设计项目栏底部：设置 · 更新 · 回收站（设计视图不显示对话历史栏，入口放到这里） */
  footer?: React.ReactNode;
  /** 打开设置页的「图片 API」（AI 视频镜头复用其中的 Gemini Key） */
  onOpenApiSettings?(): void;
}

export function DesignView({ active = true, sideCollapsed = false, footer, onOpenApiSettings }: Props): React.JSX.Element {
  const s = useDesign();
  const { project, list } = s;
  const [lastId, setLastId] = usePersisted<string>('design.lastProject', '');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [target, setTarget] = useState<DesignTarget | null>(null);
  const [mixFor, setMixFor] = useState<string | null>(null);
  const [exportResult, setExported] = useState<{ projectId: string; dir: string; files: string[]; label: string } | null>(null);
  const exported = exportResult?.projectId === project?.id ? exportResult : null;
  const [imageTarget, setImageTarget] = useState<ImageTarget | null>(null);
  const [imageTool, setImageTool] = useState<ImageTool>('pick');
  const [gen, setGenState] = useState<GenState>({ media: 'ui', imageMode: 'diverge', videoMode: 'diverge' });
  const [slideTarget, setSlideTarget] = useState<{ cardId: string; slideId: string } | null>(null);
  const [videoTarget, setVideoTarget] = useState<VideoTarget | null>(null);

  useEffect(() => {
    void loadProjects();
  }, []);
  // 首次进入时打开上次的项目
  useEffect(() => {
    if (project || s.opening || !list?.length) return;
    const id = list.some((p) => p.id === lastId) ? lastId : list[0].id;
    void openProject(id);
    // 只在列表首次加载后执行
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list]);
  useEffect(() => {
    if (project) setLastId(project.id);
    setSelectedId(null);
    setTarget(null);
    setImageTarget(null);
    setVideoTarget(null);
    setSlideTarget(null);
    setExported(null);
  }, [project?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const selected = project?.cards.find((c) => c.id === selectedId);
  const candidate = findCandidate(project, selectedId);
  const image = findImage(project, selectedId);
  const video = findVideo(project, selectedId);
  const slides = selected?.kind === 'slides' ? selected : undefined;
  const brand = selected?.kind === 'brand' ? selected : undefined;

  // 选中图片卡片时操作坞切到「图片」，视频卡片切到「视频」，方案卡片切回「界面」
  useEffect(() => {
    if (image) setGenState((g) => (g.media === 'image' ? g : { ...g, media: 'image' }));
    else if (video) setGenState((g) => (g.media === 'video' ? g : { ...g, media: 'video' }));
    else if (slides) setGenState((g) => (g.media === 'slides' ? g : { ...g, media: 'slides' }));
    else if (brand) setGenState((g) => (g.media === 'brand' ? g : { ...g, media: 'brand' }));
    else if (candidate) setGenState((g) => (g.media === 'ui' ? g : { ...g, media: 'ui' }));
  }, [image?.id, video?.id, candidate?.id, slides?.id, brand?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // 选中视频卡片时默认定位到第一个镜头；镜头被删除（或卡片被替换）后修正
  useEffect(() => {
    if (!video) return;
    if (!videoTarget || videoTarget.cardId !== video.id || !video.timeline.shots.some((s) => s.id === videoTarget.shotId)) {
      const first = video.timeline.shots[0];
      setVideoTarget(first ? { cardId: video.id, shotId: first.id } : null);
    }
  }, [video, videoTarget]);
  // 图层被删除（或撤销）后清掉失效的选中
  useEffect(() => {
    if (!imageTarget) return;
    const c = findImage(project, imageTarget.cardId);
    if (!c) setImageTarget(null);
    else if (imageTarget.layerId && !c.composition.layers.some((l) => l.id === imageTarget.layerId)) setImageTarget({ cardId: c.id, layerId: null, region: null });
  }, [project, imageTarget]);

  const deleteCard = useCallback(
    (id: string) => {
      if (!project) return;
      commit(removeCardPatch(project, id), '删除卡片');
      setSelectedId(null);
      setTarget(null);
    },
    [project],
  );

  // 撤销 / 重做 / 删除（视图隐藏时不响应）
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || isComposing(e) || typingIn(e.target) || document.querySelector('[aria-modal="true"]')) return;
      const k = e.key.toLowerCase();
      if (hasModKey(e) && k === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (hasModKey(e) && k === 'y') {
        e.preventDefault();
        redo();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
        e.preventDefault();
        deleteCard(selectedId);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, selectedId, deleteCard]);

  const ctx: DesignCtxValue | null = useMemo(
    () =>
      project
        ? {
            project,
            selectedId,
            select: (id) => {
              setSelectedId(id);
              setTarget((t) => (t && t.cardId !== id ? null : t));
              setImageTarget((t) => (t && t.cardId !== id ? null : t));
            },
            slideTarget,
            setSlideTarget,
            videoTarget,
            setVideoTarget,
            ...(onOpenApiSettings ? { openApiSettings: onOpenApiSettings } : {}),
            target,
            setTarget,
            imageTarget,
            setImageTarget,
            imageTool,
            setImageTool,
            gen,
            setGen: (g) => setGenState((cur) => ({ ...cur, ...g })),
          }
        : null,
    [project, selectedId, target, imageTarget, imageTool, gen, videoTarget, slideTarget, onOpenApiSettings],
  );

  /** 图层面板的本地修改：生成补丁后 commit，不调用 Agent */
  const layerCommit = (f: () => Parameters<typeof commit>[0], label: string, mergeKey?: string): void => {
    try {
      const patch = f();
      if (patch.length) commit(patch, label, mergeKey ? { mergeKey } : {});
    } catch (e) {
      setDesignError(e instanceof Error ? e.message : String(e));
    }
  };

  const exportCard = async (format: DesignExportFormat): Promise<void> => {
    const c = candidate ?? image ?? video ?? slides ?? brand;
    if (!project || !c) return;
    const r = await designApi().exportCard(project.id, c.id, format);
    if (!r.ok) return setDesignError(r.error.message);
    if (r.value) {
      const label = c.kind === 'slides' && format === 'html' ? 'HTML 幻灯片' : EXPORT_LABELS[format];
      setExported({ projectId: project.id, ...r.value, label });
    }
  };

  const newProject = async (): Promise<void> => {
    await createProject(`设计 ${new Date().toLocaleDateString('zh-CN')}`);
  };

  return (
    <div className="dz-view">
      {!sideCollapsed && (
        <aside className="dz-side" aria-label="设计项目">
          <div className="dz-side-scroll">
            <Section
              title="设计项目"
              action={<IconButton size="sm" icon="plus" label="新建设计项目" onClick={() => void newProject()} />}
              className="dz-projects"
            >
              {list === null ? (
                <div className="muted small">加载中…</div>
              ) : list.length === 0 ? (
                <div className="muted small">还没有设计项目</div>
              ) : (
                list.map((p) => (
                  <div
                    key={p.id}
                    role="button"
                    tabIndex={0}
                    className={`dz-project ${project?.id === p.id ? 'is-active' : ''}`}
                    onClick={() => void openProject(p.id)}
                    onKeyDown={(e) => e.key === 'Enter' && void openProject(p.id)}
                  >
                    <span className="dz-project-name">{project?.id === p.id ? project.name : p.name}</span>
                    <span className="muted small">{project?.id === p.id ? project.cards.length : p.cardCount} 张</span>
                    <IconButton
                      size="sm"
                      icon="trash"
                      label="删除项目"
                      className="dz-project-del"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (window.confirm(`确定删除设计项目「${p.name}」？删除后无法恢复。`)) void removeProject(p.id);
                      }}
                    />
                  </div>
                ))
              )}
            </Section>
            {project && (
              <Section title="简报" className="dz-brief-section">
                <BriefPanel project={project} />
              </Section>
            )}
            {project && (
              <Section title="项目设置">
                <label className="dz-review-setting small">
                  <input type="checkbox" checked={project.settings.crossReview} onChange={(e) => commit([
                    { op: 'replace', path: '/settings/crossReview', value: e.target.checked },
                  ], '调整交叉审美设置')} />
                  发散完成后提示互评
                </label>
              </Section>
            )}
            {project && <AssetLibrary />}
          </div>
          {footer}
        </aside>
      )}

      <div className="dz-work">
        {project && ctx ? (
          <DesignCtx.Provider value={ctx}>
            <div className="dz-topbar">
              <input
                key={project.id + project.name}
                className="wf-name"
                defaultValue={project.name}
                aria-label="项目名称"
                title="项目名称（点击修改）"
                onBlur={(e) => void renameProject(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && (e.target as HTMLInputElement).blur()}
              />
              <span className={`save-state ${s.dirty ? 'dirty' : 'saved'}`}>{s.dirty ? '保存中' : '已保存'}</span>
              <span className="dz-spacer" />
              <ReviewControl key={`review:${project.id}`} project={project} />
              <WorkflowControl key={`workflow:${project.id}`} project={project} />
              <IconButton size="sm" icon="rotate" label="撤销" className="dz-undo" disabled={!s.undo.length} onClick={undo} />
              <IconButton size="sm" icon="rotate" label="重做" className="dz-redo" disabled={!s.redo.length} onClick={redo} />
              <Button
                size="sm"
                variant="ghost"
                icon="plus"
                onClick={() => {
                  const base = project.cards.reduce((m, c) => Math.max(m, c.y + 600), 0);
                  commit(addGroupPatch(0, base).patch, '新建分组');
                }}
              >
                分组
              </Button>
            </div>

            {(s.error || exported) && (
              <div className="dz-banners">
                {s.error && (
                  <Banner className="dz-banner" onClose={() => setDesignError(null)}>
                    {s.error}
                  </Banner>
                )}
                {exported && (
                  <Banner tone="ok" className="dz-banner dz-export-result" onClose={() => setExported(null)}>
                    <span>已导出 {exported.label}：{exported.dir}</span>{' '}
                    <Button size="sm" variant="link" onClick={() => void window.hub.openPath(exported.dir, '.').catch(() => undefined)}>
                      打开
                    </Button>
                    {exported.files.length > 0 && <div className="dz-export-files">{exported.files.join('、')}</div>}
                  </Banner>
                )}
              </div>
            )}

            <DesignCanvas />
            <div className="dz-gen-wrap">
              <GenerateBar project={project} card={candidate} target={target} />
            </div>
          </DesignCtx.Provider>
        ) : (
          <div className="dz-welcome">
            <Icon name="image" size={28} />
            <div className="dz-empty-title">设计</div>
            <p className="muted small">写下需求，让各家先发散出方向（界面、图片、视频、幻灯片或品牌）；再点选区块批注、收敛变体，本地微调和混搭 0 额度。</p>
            <Button variant="primary" icon="plus" onClick={() => void newProject()}>
              新建设计项目
            </Button>
          </div>
        )}
      </div>

      {project && selected && (
        <aside className={`dz-panel ${video || slides ? 'is-wide' : ''}`} aria-label="卡片设置">
          <div className="dz-panel-head">
            <span className="dz-panel-title">
              {selected.kind === 'candidate' || selected.kind === 'slides' || selected.kind === 'brand'
                ? selected.spec.name
                : selected.kind === 'image' || selected.kind === 'video'
                  ? selected.name
                  : selected.kind === 'group'
                  ? selected.label
                  : selected.kind === 'reference'
                    ? '参考图'
                    : '组件'}
            </span>
            <IconButton size="sm" icon="x" label="关闭" onClick={() => setSelectedId(null)} />
          </div>
          {candidate && (
            <>
              <div className="dz-panel-meta">
                <Pill tone="accent">{ORIGIN_LABELS[candidate.origin]}</Pill>
                {candidate.route && <span className="muted small">{routeLabel(candidate.route)}</span>}
              </div>
              {candidate.spec.rationale && <p className="muted small dz-rationale">{candidate.spec.rationale}</p>}
              <div className="dz-panel-actions">
                <Button size="sm" variant="soft" onClick={() => setMixFor(candidate.id)}>
                  混搭…
                </Button>
                <Button
                  size="sm"
                  variant="soft"
                  title="复制一张新卡片，后续调整互不影响"
                  onClick={() => {
                    const r = forkCardPatch(project, candidate.id);
                    if (commit(r.patch, '派生副本')) setSelectedId(r.cardId);
                  }}
                >
                  派生副本
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void exportCard('html')}>
                  导出 HTML
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void exportCard('react')}>
                  导出 React
                </Button>
              </div>
              <Inspector
                spec={candidate.spec}
                onError={setDesignError}
                onPatch={(patch, label, mergeKey) =>
                  commit(specPatch(project, candidate.id, patch), label, mergeKey ? { mergeKey: `${candidate.id}:${mergeKey}` } : {})
                }
              />
              <Section title={`批注（${candidate.annotations.length}）`}>
                {candidate.annotations.length === 0 ? (
                  <div className="muted small">点击预览里的任意区块即可添加批注，再用「收敛」定向修改这一块。</div>
                ) : (
                  candidate.annotations.map((a) => (
                    <div key={a.id} className={`dz-note ${a.resolved ? 'is-resolved' : ''}`}>
                      <button
                        type="button"
                        className="dz-note-target"
                        title="选中该区块"
                        disabled={!a.path}
                        onClick={() => setTarget({ cardId: candidate.id, path: a.path })}
                      >
                        {a.path ? blockLabel(candidate.spec, a.path) : '整张卡片'}
                      </button>
                      <div className="dz-note-text">{a.text}</div>
                      <div className="dz-note-actions">
                        <Button
                          size="sm"
                          variant="link"
                          onClick={() =>
                            commit(resolveAnnotationPatch(project, candidate.id, a.id, !a.resolved), a.resolved ? '恢复批注' : '处理批注')
                          }
                        >
                          {a.resolved ? '重新打开' : '标为已处理'}
                        </Button>
                        <IconButton
                          size="sm"
                          icon="trash"
                          label="删除批注"
                          onClick={() => commit(removeAnnotationPatch(project, candidate.id, a.id), '删除批注')}
                        />
                      </div>
                    </div>
                  ))
                )}
              </Section>
            </>
          )}
          {image && (
            <>
              <div className="dz-panel-meta">
                <Pill tone="accent">{IMAGE_ORIGIN_LABELS[image.origin]}</Pill>
                {image.route && <span className="muted small">{routeLabel(image.route)}</span>}
              </div>
              <div className="dz-panel-actions">
                <Button
                  size="sm"
                  variant="soft"
                  title="复制一张新卡片，后续调整互不影响"
                  onClick={() => {
                    const r = forkImagePatch(project, image.id);
                    if (commit(r.patch, '派生副本')) setSelectedId(r.cardId);
                  }}
                >
                  派生副本
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void exportCard('png')}>
                  导出 PNG
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void exportCard('svg')}>
                  导出 SVG
                </Button>
              </div>
              <LayerPanel
                card={image}
                target={imageTarget}
                tool={imageTool}
                onTool={setImageTool}
                onSelectLayer={(layerId) => setImageTarget({ cardId: image.id, layerId, region: null })}
                onChange={(layerId, changes: LayerChanges, label, mergeKey) =>
                  layerCommit(() => setLayerPatch(project, image.id, layerId, changes), label, mergeKey ? `${image.id}:${mergeKey}` : undefined)
                }
                onMove={(layerId, dir) => layerCommit(() => moveLayerPatch(project, image.id, layerId, dir), '调整图层顺序')}
                onRemove={(layerId) => layerCommit(() => removeLayerPatch(project, image.id, layerId), '删除图层')}
                onReplaceAsset={(layerId, asset) => layerCommit(() => replaceLayerAssetPatch(project, image.id, layerId, asset), '替换图层图片')}
                onRedo={(layerId) => {
                  setImageTarget({ cardId: image.id, layerId, region: null });
                  setGenState((g) => ({ ...g, media: 'image', imageMode: 'redo' }));
                }}
                onInpaint={(layerId) => {
                  setImageTarget((t) => ({ cardId: image.id, layerId, region: t?.cardId === image.id && t.layerId === layerId ? t.region : null }));
                  setImageTool('region');
                  setGenState((g) => ({ ...g, media: 'image', imageMode: 'inpaint' }));
                }}
                knownAssets={knownAssets}
                onError={setDesignError}
              />
            </>
          )}
          {video && (
            <>
              <div className="dz-panel-meta">
                <Pill tone="accent">{VIDEO_ORIGIN_LABELS[video.origin]}</Pill>
                <span className="muted small">{video.timeline.aspectRatio === '9:16' ? '竖屏 720×1280' : '横屏 1280×720'} · 30 fps</span>
                {video.route && <span className="muted small">{routeLabel(video.route)}</span>}
              </div>
              <TimelinePanel
                project={project}
                card={video}
                target={videoTarget}
                onSelectShot={(shotId) => setVideoTarget({ cardId: video.id, shotId })}
                onCommit={(f, label) => layerCommit(f, label)}
                onRedoShot={(shotId) => {
                  setVideoTarget({ cardId: video.id, shotId });
                  setGenState((g) => ({ ...g, media: 'video', videoMode: 'redo' }));
                }}
                onExport={(format) => void exportCard(format)}
                {...(onOpenApiSettings ? { openApiSettings: onOpenApiSettings } : {})}
              />
            </>
          )}
          {slides && <SlidesPanel key={`slides:${slides.id}`} project={project} card={slides}
            slideId={slideTarget?.cardId === slides.id ? slideTarget.slideId : undefined}
            onSelect={(slideId) => setSlideTarget({ cardId: slides.id, slideId })}
            onRefine={(slideId) => {
              setSlideTarget({ cardId: slides.id, slideId });
              setGenState((g) => ({ ...g, media: 'slides', slidesMode: 'refine' }));
            }}
            onExport={(format) => void exportCard(format)} />}
          {brand && <BrandPanel key={`brand:${brand.id}`} project={project} card={brand} onExport={(format) => void exportCard(format)} />}
          {isReviewable(selected) && <ReviewDetails key={`reviews:${selected.id}`} project={project} card={selected} />}
          {isReviewable(selected) && selected.kind !== 'candidate' && selected.kind !== 'slides' &&
            <CardNotes key={`notes:${selected.id}`} project={project} card={selected} />}
          <div className="dz-panel-foot">
            <ZeroQuota />
            <span className="dz-spacer" />
            <Button size="sm" variant="danger" icon="trash" onClick={() => deleteCard(selected.id)}>
              删除卡片
            </Button>
          </div>
        </aside>
      )}

      {project && mixFor && (
        <MixDialog
          project={project}
          baseCardId={mixFor}
          onClose={() => setMixFor(null)}
          onApply={(patch, cardId) => {
            if (commit(patch, '混搭')) setSelectedId(cardId);
            setMixFor(null);
          }}
        />
      )}
    </div>
  );
}
