import { useState } from 'react';
import type { BrandCard, DesignProject, ReviewableDesignCard, SlideLayout, SlidesCard } from '@shared/design/types';
import { Button, Field, IconButton, Section } from '../ui';
import { commit, setDesignError, useDesign } from './designStore';
import { useAssetUrls } from './assets';
import { SlideThumbnail } from './cards/P4Cards';
import { brandProjectPatch, SLIDE_LAYOUT_LABELS, slidePagePatch } from './p4Ops';
import { cardIndex, newId, removeAnnotationPatch, resolveAnnotationPatch, specPatch } from './ops';
import { Inspector } from './Inspector';
import { ZeroQuota } from './ZeroQuota';

export function SlidesPanel({ project, card, slideId, onSelect, onRefine, onExport }: {
  project: DesignProject;
  card: SlidesCard;
  slideId: string | undefined;
  onSelect(id: string): void;
  onRefine(id: string): void;
  onExport(format: 'html' | 'pdf'): void;
}): React.JSX.Element {
  const { library } = useDesign();
  const current = card.spec.slides.find((page) => page.id === slideId) ?? card.spec.slides[0];
  const image = current?.imageAssetId;
  const assets = useAssetUrls(project.id, image ? [image] : [], project.rev);
  const addImage = (id: string): void => {
    if (!current) return;
    const asset = (library ?? project.assets).find((item) => item.id === id);
    const patch = slidePagePatch(project, card.id, current.id, { imageAssetId: id || null });
    if (asset && !project.assets.some((item) => item.id === id)) patch.unshift({ op: 'add', path: '/assets/-', value: asset });
    commit(patch, '修改幻灯片图片');
  };
  return (
    <>
      <div className="dz-panel-actions">
        <Button size="sm" variant="ghost" onClick={() => onExport('html')}>导出 HTML</Button>
        <Button size="sm" variant="ghost" onClick={() => onExport('pdf')}>导出 PDF</Button>
      </div>
      <Section title="幻灯片" action={<ZeroQuota />}>
        <Field label="画面比例">
          <select value={card.spec.aspectRatio} onChange={(e) => commit(specPatch(project, card.id,
            [{ op: 'replace', path: '/aspectRatio', value: e.target.value }]), '调整画面比例')}>
            <option value="16:9">16:9</option><option value="4:3">4:3</option>
          </select>
        </Field>
        {current && (
          <>
            <Field label="选中页面">
              <select value={current.id} onChange={(event) => onSelect(event.target.value)}>
                {card.spec.slides.map((page, i) => <option key={page.id} value={page.id}>{i + 1}. {page.title}</option>)}
              </select>
            </Field>
            <SlideThumbnail spec={card.spec} slideId={current.id} assets={assets} width={264} />
            <Field label="页面标题">
              <input key={`${current.id}:${current.title}`} defaultValue={current.title} maxLength={200}
                onBlur={(event) => {
                  const patch = slidePagePatch(project, card.id, current.id, { title: event.target.value });
                  if (!patch.length) event.target.value = current.title;
                  else commit(patch, '修改幻灯片标题');
                }}
                onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur(); }} />
            </Field>
            <Field label="页面版式">
              <select value={current.layout} onChange={(event) => commit(
                slidePagePatch(project, card.id, current.id, { layout: event.target.value as SlideLayout }), '调整幻灯片版式')}>
                {Object.entries(SLIDE_LAYOUT_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </Field>
            {current.layout === 'image-text' && <Field label="页面图片">
              <select value={image ?? ''} onChange={(event) => addImage(event.target.value)}>
                <option value="">无图片</option>
                {(library ?? project.assets).filter((asset) => asset.mime.startsWith('image/')).map((asset) =>
                  <option key={asset.id} value={asset.id}>{asset.file}</option>)}
              </select>
            </Field>}
            <Button size="sm" variant="soft" onClick={() => onRefine(current.id)}>收敛选中页</Button>
          </>
        )}
      </Section>
      <details className="dz-slide-adjust">
        <summary>配色与排版</summary>
        <Inspector spec={card.spec} onError={setDesignError} onPatch={(patch, label, mergeKey) =>
          commit(specPatch(project, card.id, patch), label, mergeKey ? { mergeKey: `${card.id}:${mergeKey}` } : {})} />
      </details>
      <CardNotes key={current?.id} project={project} card={card} slideId={current?.id} />
    </>
  );
}

export function BrandPanel({ project, card, onExport }: {
  project: DesignProject;
  card: BrandCard;
  onExport(format: 'svg' | 'png' | 'tokens-json'): void;
}): React.JSX.Element {
  const [targetId, setTargetId] = useState('');
  const targets = project.cards.filter((item) => item.kind === 'candidate' || item.kind === 'slides');
  const id = targets.some((target) => target.id === targetId) ? targetId : '';
  return (
    <>
      <div className="dz-panel-actions">
        <Button size="sm" variant="ghost" onClick={() => onExport('svg')}>导出 Logo SVG</Button>
        <Button size="sm" variant="ghost" onClick={() => onExport('png')}>导出 Logo PNG</Button>
        <Button size="sm" variant="ghost" onClick={() => onExport('tokens-json')}>导出 Tokens JSON</Button>
      </div>
      <Section title="应用色板与字体" action={<ZeroQuota />}>
        <Field label="目标卡片">
          <select value={id} onChange={(event) => setTargetId(event.target.value)}>
            <option value="">{targets.length ? '选择界面或幻灯片卡片' : '暂无可应用的卡片'}</option>
            {targets.map((target) => <option key={target.id} value={target.id}>{target.spec.name}</option>)}
          </select>
        </Field>
        <Button size="sm" variant="soft" disabled={!id} onClick={() => commit(brandProjectPatch(project, card.id, id), '应用品牌色板与字体')}>
          应用到卡片
        </Button>
      </Section>
    </>
  );
}

export function CardNotes({ project, card, slideId }: { project: DesignProject; card: ReviewableDesignCard; slideId?: string }): React.JSX.Element | null {
  const [draft, setDraft] = useState('');
  const notes = card.annotations ?? [];
  const slideIndex = card.kind === 'slides' ? card.spec.slides.findIndex((item) => item.id === slideId) : -1;
  const isSlides = slideIndex >= 0;
  if (!notes.length && !isSlides) return null;
  const add = (): void => {
    const text = draft.trim();
    if (!text || !isSlides) return;
    const note = { id: newId('note'), path: `/slides/${slideIndex}`, text, createdAt: Date.now() };
    if (commit([{ op: 'add', path: `/cards/${cardIndex(project, card.id)}/annotations/-`, value: note }], '添加页面批注')) setDraft('');
  };
  return (
    <Section title={`批注（${notes.length}）`}>
      {isSlides && <>
        <Field label="选中页批注"><textarea rows={2} value={draft} onChange={(event) => setDraft(event.target.value)} /></Field>
        <Button size="sm" variant="soft" disabled={!draft.trim()} onClick={add}>添加批注</Button>
      </>}
      {notes.map((note) => {
        const page = /^\/slides\/(\d+)(?:\/|$)/.exec(note.path);
        return <div key={note.id} className={`dz-note ${note.resolved ? 'is-resolved' : ''}`}>
          <span className="muted small">{page ? `第 ${Number(page[1]) + 1} 页` : '整张卡片'}</span>
          <p className="dz-note-text">{note.text}</p>
          <div className="dz-note-actions">
            <Button size="sm" variant="link" onClick={() =>
              commit(resolveAnnotationPatch(project, card.id, note.id, !note.resolved), note.resolved ? '恢复批注' : '处理批注')}>
              {note.resolved ? '重新打开' : '标为已处理'}
            </Button>
            <IconButton size="sm" icon="trash" label="删除批注" onClick={() => commit(removeAnnotationPatch(project, card.id, note.id), '删除批注')} />
          </div>
        </div>;
      })}
    </Section>
  );
}
