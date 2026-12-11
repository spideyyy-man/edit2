import type { ProjectSettings } from '@cutroom/shared';

/** The finishing look per grade: contrast and saturation, a colour balance, grain, then a vignette. */
const LOOKS: Record<Exclude<ProjectSettings['grade'], 'auto' | 'none'>, { eq: string; balance?: string; grain?: number; vignette?: string }> = {
  warm: { eq: 'contrast=1.05:saturation=1.08', balance: 'rs=0.06:gs=0.01:bs=-0.06:rm=0.04:bm=-0.04', vignette: 'PI/6' },
  cool: { eq: 'contrast=1.05:saturation=0.95', balance: 'rs=-0.05:bs=0.06:bm=0.04', vignette: 'PI/6' },
  punchy: { eq: 'contrast=1.12:saturation=1.25', vignette: 'PI/6' },
  filmic: { eq: 'contrast=1.08:saturation=0.9:gamma=1.02', balance: 'rs=0.04:bs=-0.03:bh=0.04', grain: 6, vignette: 'PI/5' },
  mono: { eq: 'contrast=1.1', grain: 5, vignette: 'PI/5' },
};

/** 'auto' follows the project style; clean and minimal stay ungraded. */
const AUTO: Record<ProjectSettings['style'], ProjectSettings['grade']> = {
  cinematic: 'filmic', energetic: 'punchy', documentary: 'warm', clean: 'none', minimal: 'none',
};

/** The grade an idea's art direction gives the project: only while the person left it on 'auto'. */
export function adoptedGrade(current: ProjectSettings['grade'], proposed: ProjectSettings['grade'] | undefined): ProjectSettings['grade'] | null {
  return current === 'auto' && proposed && proposed !== 'auto' ? proposed : null;
}

/**
 * The ffmpeg filter chain for a grade, or null for none. `grain` is off for QC previews: grain that
 * changes every frame would hide a frozen picture from freezedetect.
 */
export function gradeFilter(grade: ProjectSettings['grade'], style: ProjectSettings['style'], grain = true): string | null {
  const g = grade === 'auto' ? AUTO[style] : grade;
  if (g === 'none' || g === 'auto') return null;
  const l = LOOKS[g];
  return [
    g === 'mono' ? 'hue=s=0' : '',
    `eq=${l.eq}`,
    l.balance ? `colorbalance=${l.balance}` : '',
    grain && l.grain ? `noise=alls=${l.grain}:allf=t` : '',
    l.vignette ? `vignette=${l.vignette}` : '',
  ].filter(Boolean).join(',');
}
