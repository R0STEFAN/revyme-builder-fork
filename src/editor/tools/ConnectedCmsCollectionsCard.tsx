// ConnectedCmsCollectionsCard.tsx — Shows CMS/API collections connected to a Code Component
// (both on a page instance and inside Visual Code Component Editor).
import { useMemo } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useControl } from '../controls/ControlProvider';
import { ToolSection } from '../controls';
import {
  activeCmsCollectionAtom,
  apiCollectionsConfigAtom,
  collectionDataAtom,
  collectionSchemasAtom,
} from '@/code/stores/cms-store';
import { leftPanelAtom } from '@/code/stores/left-panel-store';
import { codeAtom } from '@/code/stores/store';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { projectFS, projectVersionAtom } from '@/code/project/project-fs';
import { isVisualCodeComponentModeAtom } from '@/code/stores/code-component-inspect-store';
import { trace } from '@/shared/debug-trace';

const CMS_JSON_IMPORT_RE = /@\/cms\/([a-zA-Z0-9_-]+)\.json/g;
const CMS_COLLECTIONS_TAG_RE = /@cmsCollections\s+([^\n*]+)/g;

function extractCmsSlugsFromSource(code: string): string[] {
  const seen = new Set<string>();
  const slugs: string[] = [];
  const add = (slug: string) => {
    const clean = slug.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      slugs.push(clean);
    }
  };
  CMS_JSON_IMPORT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CMS_JSON_IMPORT_RE.exec(code)) !== null) {
    add(m[1]);
  }
  CMS_COLLECTIONS_TAG_RE.lastIndex = 0;
  while ((m = CMS_COLLECTIONS_TAG_RE.exec(code)) !== null) {
    for (const part of m[1].split(/[,\s]+/)) {
      add(part);
    }
  }
  return slugs;
}

export default function ConnectedCmsCollectionsCard() {
  const { node } = useControl();
  const isVisualCodeComponentMode = useAtomValue(isVisualCodeComponentModeAtom);
  const activeFile = useAtomValue(activeFilePathAtom);
  const activeCode = useAtomValue(codeAtom);
  const projectVersion = useAtomValue(projectVersionAtom);
  const schemas = useAtomValue(collectionSchemasAtom);
  const data = useAtomValue(collectionDataAtom);
  const apiCollections = useAtomValue(apiCollectionsConfigAtom);
  const setLeftPanel = useSetAtom(leftPanelAtom);
  const setActiveCollection = useSetAtom(activeCmsCollectionAtom);

  const componentSource = useMemo(() => {
    void projectVersion;
    if (isVisualCodeComponentMode) return activeCode || '';
    if (node?.isCodeComponent && node.componentFile) {
      return projectFS.readFile(node.componentFile) || '';
    }
    if (activeFile.startsWith('components/')) {
      return projectFS.readFile(activeFile) || '';
    }
    return '';
  }, [isVisualCodeComponentMode, activeCode, node?.isCodeComponent, node?.componentFile, activeFile, projectVersion]);

  const slugs = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const loopSource = node?.collectionList?.source;
    if (loopSource && !seen.has(loopSource)) {
      seen.add(loopSource);
      out.push(loopSource);
    }
    if (componentSource) {
      for (const s of extractCmsSlugsFromSource(componentSource)) {
        if (!seen.has(s)) {
          seen.add(s);
          out.push(s);
        }
      }
    }
    return out;
  }, [node?.collectionList?.source, componentSource]);

  if (!node) return null;
  if (!isVisualCodeComponentMode && !node.isCodeComponent) return null;
  if (slugs.length === 0) return null;

  const openCollection = (slug: string) => {
    trace.action('connected-cms-card:open-collection', { slug, nodeId: node.id });
    setActiveCollection(slug);
    setLeftPanel('cms');
  };

  return (
    <ToolSection title={node.collectionList ? 'Collection List' : 'Connected CMS'}>
      <div className="flex flex-col gap-1.5">
        {slugs.map((slug) => {
          const schema = schemas.get(slug);
          const apiCfg = apiCollections.get(slug);
          const itemCount = data.get(slug)?.length ?? 0;
          const isListSource = node.collectionList?.source === slug;
          const label = schema?.name || apiCfg?.name || slug;
          return (
            <button
              key={slug}
              type="button"
              onClick={() => openCollection(slug)}
              className="flex items-center justify-between gap-2 w-full px-2 py-1.5 rounded bg-[var(--input-bg)] border border-[var(--border-light)] hover:border-[var(--accent)] transition-colors text-left cursor-pointer"
            >
              <div className="min-w-0 flex flex-col">
                <span className="text-[11px] font-medium text-[var(--text-primary)] truncate">
                  {label}
                  {apiCfg ? ' (API)' : ''}
                </span>
                <span className="text-[10px] text-[var(--text-tertiary)] truncate">
                  {isListSource && node.collectionList?.itemVar
                    ? `Loop item: ${node.collectionList.itemVar} · ${itemCount} cached`
                    : `${slug} · ${itemCount} items`}
                </span>
              </div>
              <span className="text-[10px] font-medium text-[var(--accent)] shrink-0">
                Open
              </span>
            </button>
          );
        })}
      </div>
    </ToolSection>
  );
}
